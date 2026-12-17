import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { quoteCommandArg } from '../shared/command-tokens.ts'
import {
  commandPinsSessionId,
  extractCommandSessionId,
  syncCommandSessionId,
} from '../shared/handoff-command.ts'
import { inferPresetFromStartupCommand } from '../shared/presets.ts'
import type { AgentNode, ResolvedLaunch } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { resolvePreset } from './presets.ts'
import type { LiveNodeLookup } from './pty-types.ts'
import { RESUME_IN_PLACE_BRANDS, STARTUP_SESSION_BIND_WINDOW_MS } from './session-arbitration.ts'
import { buildLaunchWithTranscriptGuard } from './session-resume-guard.ts'

export const normalizeCwdKey = (cwd: string): string => {
  const resolved = resolve(cwd)
  let key: string
  try {
    key = realpathSync(resolved)
  } catch {
    key = resolved
  }
  const trimmed = key.replace(/[\\/]+$/, '')
  key = trimmed || key
  return process.platform === 'win32' ? key.replace(/^\\\\\?\\/, '').toLowerCase() : key
}

export const launchPinsSession = (
  db: StudioDb,
  node: AgentNode,
  sessionId: string,
  built?: ResolvedLaunch
): boolean => {
  try {
    const launch = built ?? buildLaunchWithTranscriptGuard(db, node, { resume: true })
    if (launch.freshSessionId && launch.freshSessionId === sessionId) return true
    if (!launch.capabilities?.resume_args) return false
    const command = node.startup_command?.trim()
      ? (launch.args.at(-1) ?? '')
      : [quoteCommandArg(launch.command), ...launch.args.map(quoteCommandArg)].join(' ')
    return commandPinsSessionId(command, sessionId, launch.freshSessionId)
  } catch {
    return false
  }
}

export const syncStartupCommandSessionId = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  sessionId: string
): string | null => {
  const command = node.startup_command?.trim()
  if (!command) return null
  const presets = db.listPresets()
  const caps =
    inferPresetFromStartupCommand(presets, command).capabilities ??
    (node.preset_id && node.preset_id !== 'custom'
      ? resolvePreset(db, node.preset_id, presets).capabilities
      : null)
  if (!caps?.resume_args) return null
  const synced = syncCommandSessionId(command, sessionId, caps.resume_args)
  return synced === node.startup_command ? null : synced
}

export class SameCwdStartupLock {
  private readonly chains = new Map<string, Promise<void>>()

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly provisionalCwds: () => Iterable<{
      nodeId: string
      cwd: string
      startedAt: number
      boundSessionId?: string | null
      expectedInitialSessionId?: string | null
      pinnedInitialSession?: boolean
    }>,
    private readonly startingNodeIds?: () => Iterable<string>
  ) {}

  // Same-cwd peers may spawn in parallel only when every peer's actual launch command pins its
  // own distinct session_id. Bare `-c`/`--continue`, shell chains, and interpreters resolve
  // "latest in cwd" at launch time and must serialize on the shared cwd key (across tasks too).
  needsLock(node: AgentNode, launch?: ResolvedLaunch): boolean {
    const cwdKey = normalizeCwdKey(node.cwd)
    const recoveryStates = new Map(
      this.db.listRecoveryEntries().map((entry) => [entry.node_id, entry.state])
    )
    const selfLive = this.live.get(node.id)
    const selfSession = (
      selfLive?.boundSessionId ||
      selfLive?.expectedInitialSessionId ||
      node.session_id ||
      extractCommandSessionId(node.startup_command) ||
      ''
    ).trim()
    const seen = new Set<string>()
    const claim = (id: string): boolean => {
      if (!id || seen.has(id)) return false
      seen.add(id)
      return true
    }
    if (!claim(selfSession) || !launchPinsSession(this.db, node, selfSession, launch)) return true

    const provisionalIds = new Set<string>()
    for (const p of this.provisionalCwds()) {
      if (p.nodeId === node.id) continue
      provisionalIds.add(p.nodeId)
      if (normalizeCwdKey(p.cwd) !== cwdKey) continue
      const peerSession = (p.boundSessionId || p.expectedInitialSessionId || '').trim()
      if (!p.pinnedInitialSession || !claim(peerSession)) return true
    }

    const starting = new Set(this.startingNodeIds?.())
    for (const peer of this.db.listNodes()) {
      if (peer.id === node.id || provisionalIds.has(peer.id)) continue
      if (normalizeCwdKey(peer.cwd) !== cwdKey) continue
      const live = this.live.get(peer.id)
      const recoveryState = recoveryStates.get(peer.id)
      const active = live
        ? !live.disposed
        : starting.has(peer.id) ||
          peer.status === 'starting' ||
          peer.status === 'running' ||
          peer.status === 'idle' ||
          recoveryState === 'pending' ||
          recoveryState === 'starting'
      if (!active) continue
      const capabilities = live?.capabilities ?? null
      if (capabilities && !capabilities.resume_args && !capabilities.session_capture) continue
      const peerSession = (
        live?.boundSessionId ||
        live?.expectedInitialSessionId ||
        peer.session_id ||
        extractCommandSessionId(peer.startup_command) ||
        ''
      ).trim()
      if (!claim(peerSession)) return true
      if (
        !live?.expectedInitialSessionId &&
        !live?.pinnedInitialSession &&
        !launchPinsSession(this.db, peer, peerSession)
      ) {
        return true
      }
    }
    return false
  }

  private hasUnsettledPeer(nodeId: string, cwdKey: string): boolean {
    const now = Date.now()
    for (const p of this.provisionalCwds()) {
      if (p.nodeId === nodeId || p.pinnedInitialSession) continue
      if (normalizeCwdKey(p.cwd) === cwdKey) return true
    }
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === nodeId || peer.pinnedInitialSession) continue
      if (peer.disposed || !peer.capabilities?.resume_args) continue
      if (peer.expectedInitialSessionId && !peer.boundSessionId) continue
      const peerBrand = peer.capabilities.brand ?? 'generic'
      if (peer.boundSessionId && RESUME_IN_PLACE_BRANDS.has(peerBrand)) continue
      if (
        peer.hasCapturedSessionSinceStart ||
        now - peer.startedAt >= STARTUP_SESSION_BIND_WINDOW_MS
      ) {
        continue
      }
      const peerNode = this.db.getNode(peerId)
      if (peerNode && normalizeCwdKey(peerNode.cwd) === cwdKey) return true
    }
    return false
  }

  async run<T>(nodeId: string, cwd: string, task: () => Promise<T>): Promise<T> {
    const cwdKey = normalizeCwdKey(cwd)
    const previous = this.chains.get(cwdKey) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.chains.set(cwdKey, tail)
    await previous
    try {
      const deadline = Date.now() + STARTUP_SESSION_BIND_WINDOW_MS
      while (Date.now() < deadline && this.hasUnsettledPeer(nodeId, cwdKey)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
      }
      return await task()
    } finally {
      release()
      if (this.chains.get(cwdKey) === tail) this.chains.delete(cwdKey)
    }
  }
}
