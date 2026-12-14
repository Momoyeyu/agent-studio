import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { normalizeSessionPromptText } from '../shared/session-prompts.ts'
import { stripTerminalInputControls } from '../shared/terminal.ts'
import type { AgentNode, CommandPreset, PresetCapabilities } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { inferPresetFromStartupCommand, resolvePreset } from './presets.ts'
import {
  clearTimer,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
  SESSION_SWITCH_WINDOW_MS,
} from './pty-types.ts'
import {
  RESUME_IN_PLACE_BRANDS,
  type SessionPeerState,
  STARTUP_SESSION_BIND_WINDOW_MS,
  shouldDeferSameCwdSessionCandidate,
  toSessionPeerState,
} from './session-arbitration.ts'
import {
  extractSessionIdFromCommand,
  type SessionCaptureCandidate,
  type SessionCaptureHandle,
  type SessionCaptureInput,
  startSessionCapture,
} from './session-capture.ts'

const SESSION_SIGNAL_FLUSH_MS = 350
const RECENT_PROMPT_LIMIT = 6
const MAX_PROMPT_DRAFT_CHARS = 16384

type CaptureOverrides = Omit<
  SessionCaptureInput,
  | 'cwd'
  | 'getChildPid'
  | 'getOutput'
  | 'getOutputLength'
  | 'isSessionClaimed'
  | 'shouldDeferNewSession'
  | 'onCapture'
  | 'onModelDetected'
>

export class SessionBindingArbiter {
  private cwdStartupChains = new Map<string, Promise<void>>()

  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly getOutput: (entry: LiveNode) => string,
    private readonly onNodesChanged: (taskId: string) => void
  ) {}

  noteSessionSwitchSignal(liveNode: LiveNode): void {
    liveNode.lastSessionSignalAt = Date.now()
    liveNode.pendingSwitchAt = liveNode.lastSessionSignalAt
    liveNode.sessionCapture?.noteSessionSignal()
    clearTimer(liveNode, 'sessionFlushTimer')
    liveNode.sessionFlushTimer = setTimeout(() => {
      liveNode.sessionFlushTimer = null
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
      liveNode.sessionCapture?.flushNow()
    }, SESSION_SIGNAL_FLUSH_MS)
    liveNode.sessionFlushTimer.unref?.()
  }

  appendPromptDraft(liveNode: LiveNode, rawText: string): void {
    if (!rawText) return
    const cleaned = stripTerminalInputControls(rawText.replace(/\r?\n+/g, ' '))
    if (!cleaned) return
    liveNode.promptDraft = (liveNode.promptDraft + cleaned).slice(-MAX_PROMPT_DRAFT_CHARS)
  }

  trimPromptDraft(liveNode: LiveNode, count: number): void {
    if (!liveNode.promptDraft || count <= 0) return
    const chars = [...liveNode.promptDraft]
    liveNode.promptDraft = chars.slice(0, Math.max(0, chars.length - count)).join('')
  }

  // In-memory only: used to disambiguate concurrent same-cwd transcripts by first user prompt.
  recordSubmittedPrompt(liveNode: LiveNode, rawText: string): void {
    const now = Date.now()
    liveNode.lastPromptSubmitAt = now
    const normalized = normalizeSessionPromptText(rawText)
    if (rawText.trimStart().startsWith('/') || normalized.startsWith('/')) {
      this.noteSessionSwitchSignal(liveNode)
    } else if (normalized.length >= 2) {
      liveNode.sessionCapture?.noteSessionSignal()
      liveNode.recentPrompts.push({ text: normalized, submittedAt: now })
      liveNode.recentPrompts = liveNode.recentPrompts
        .filter((item) => now - item.submittedAt < SESSION_SWITCH_WINDOW_MS)
        .slice(-RECENT_PROMPT_LIMIT)
    }
    if (!liveNode.hasCapturedSessionSinceStart || liveNode.pendingSwitchAt > 0) {
      clearTimer(liveNode, 'promptProbeTimer')
      liveNode.promptProbeTimer = setTimeout(() => {
        liveNode.promptProbeTimer = null
        if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
        if (!liveNode.hasCapturedSessionSinceStart || liveNode.pendingSwitchAt > 0) {
          liveNode.sessionCapture?.flushNow()
        }
      }, 900)
      liveNode.promptProbeTimer.unref?.()
    }
  }

  resolveInitialSessionId(node: AgentNode): string | null {
    const initialFromCmd = extractSessionIdFromCommand(node.startup_command)
    const initialSessionId = node.session_id?.trim() || initialFromCmd || null
    if (!node.session_id && initialFromCmd) {
      this.db.updateNode(node.id, { session_id: initialFromCmd })
      this.onNodesChanged(node.task_id)
    }
    return initialSessionId
  }

  startCapture(
    node: AgentNode,
    options: CaptureOverrides & { getLiveRef: () => LiveNode | null; trackModel: boolean }
  ): SessionCaptureHandle | null {
    const nodeId = node.id
    const isEntryActive = (entry: LiveNode | null) => {
      if (!entry) return true
      const current = this.live.get(nodeId)
      return !entry.disposed && (!current || current === entry)
    }
    return startSessionCapture({
      ...options,
      cwd: node.cwd,
      getChildPid: () => options.getLiveRef()?.proc.pid,
      getOutput: () => {
        const entry = options.getLiveRef()
        return entry ? this.getOutput(entry) : ''
      },
      getOutputLength: () => options.getLiveRef()?.totalCharOffset ?? 0,
      isSessionClaimed: (sessionId) => this.isSessionClaimedByOther(nodeId, sessionId),
      shouldDeferNewSession: (candidate) =>
        this.shouldDeferSessionCandidate(nodeId, node.cwd, candidate),
      onCapture: (sessionId) => {
        const entry = options.getLiveRef()
        if (!isEntryActive(entry)) return
        if (entry) {
          const changed = entry.boundSessionId !== sessionId
          entry.boundSessionId = sessionId
          entry.boundAt = Date.now()
          entry.hasCapturedSessionSinceStart = true
          if (changed) entry.pendingSwitchAt = 0
        }
        const current = this.db.getNode(nodeId)
        if (current && current.session_id !== sessionId) {
          this.db.updateNode(nodeId, { session_id: sessionId })
          this.onNodesChanged(current.task_id)
        }
      },
      onModelDetected: options.trackModel
        ? (model) => {
            if (!isEntryActive(options.getLiveRef())) return
            const current = this.db.getNode(nodeId)
            if (!current || current.model?.trim()) return
            if (current.detected_model === model && current.detected_model_source === 'session') {
              return
            }
            this.db.updateNode(nodeId, {
              detected_model: model,
              detected_model_source: 'session',
            })
            this.onNodesChanged(current.task_id)
          }
        : undefined,
    })
  }

  private normalizeCwdKey(cwd: string): string {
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

  private isSessionClaimedByOther(nodeId: string, sessionId: string): boolean {
    for (const [otherId, other] of this.live.entries()) {
      if (otherId !== nodeId && other.boundSessionId === sessionId) return true
    }
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const cwdKey = this.normalizeCwdKey(node.cwd)
    for (const other of this.db.listNodes()) {
      if (other.id === nodeId) continue
      if (other.task_id !== node.task_id && this.normalizeCwdKey(other.cwd) !== cwdKey) continue
      if (other.session_id?.trim() === sessionId) return true
    }
    return false
  }

  private shouldDeferSessionCandidate(
    nodeId: string,
    cwd: string,
    candidate: SessionCaptureCandidate
  ): boolean {
    const self = this.live.get(nodeId)
    if (!self) return false
    const node = this.db.getNode(nodeId)
    if (!node) return false
    const brand = self.capabilities?.brand ?? 'generic'
    const cwdKey = this.normalizeCwdKey(cwd)
    const peers: SessionPeerState[] = []
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === nodeId || peer.userStopped || !peer.capabilities) continue
      if ((peer.capabilities.brand ?? 'generic') !== brand) continue
      const peerNode = this.db.getNode(peerId)
      if (peerNode && this.normalizeCwdKey(peerNode.cwd) === cwdKey) {
        peers.push(toSessionPeerState(peer, brand))
      }
    }
    return shouldDeferSameCwdSessionCandidate(toSessionPeerState(self, brand), peers, candidate)
  }

  private hasUnsettledSameCwdPeer(nodeId: string, taskId: string, cwdKey: string): boolean {
    const now = Date.now()
    for (const [peerId, peer] of this.live.entries()) {
      if (peerId === nodeId || peer.taskId !== taskId) continue
      if (peer.userStopped || peer.disposed || !peer.capabilities?.resume_args) continue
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
      if (peerNode && this.normalizeCwdKey(peerNode.cwd) === cwdKey) return true
    }
    return false
  }

  // Same-cwd peers that all hold distinct bound session_ids only fork via transcript lineage or
  // explicit user prompts, so they can spawn in parallel without waiting on the 8s bind window.
  needsSameCwdStartupLock(node: AgentNode): boolean {
    const cwdKey = this.normalizeCwdKey(node.cwd)
    const recoveryStates = new Map(
      this.db.listRecoveryEntries().map((entry) => [entry.node_id, entry.state])
    )
    const peers = this.db.listNodes(node.task_id).filter((peer) => {
      if (peer.id === node.id || this.normalizeCwdKey(peer.cwd) !== cwdKey) return false
      const live = this.live.get(peer.id)
      if (live) return !live.userStopped && !live.disposed
      const recoveryState = recoveryStates.get(peer.id)
      return (
        peer.status === 'starting' ||
        peer.status === 'running' ||
        peer.status === 'idle' ||
        recoveryState === 'pending' ||
        recoveryState === 'starting'
      )
    })

    const seen = new Set<string>()
    const claim = (id: string | null | undefined): boolean => {
      const trimmed = id?.trim() ?? ''
      if (!trimmed || seen.has(trimmed)) return false
      seen.add(trimmed)
      return true
    }
    const selfSession =
      this.live.get(node.id)?.boundSessionId ||
      node.session_id ||
      extractSessionIdFromCommand(node.startup_command)
    if (!claim(selfSession)) return true

    let presets: CommandPreset[] | null = null
    for (const peer of peers) {
      const live = this.live.get(peer.id)
      let capabilities = live?.capabilities ?? null
      if (!live) {
        presets ??= this.db.listPresets()
        capabilities = this.resolvePeerCapabilities(peer, presets)
      }
      if (capabilities && !capabilities.resume_args && !capabilities.session_capture) continue
      const peerSession =
        live?.boundSessionId ||
        live?.expectedInitialSessionId ||
        peer.session_id ||
        extractSessionIdFromCommand(peer.startup_command)
      if (!claim(peerSession)) return true
    }
    return false
  }

  private resolvePeerCapabilities(
    peer: AgentNode,
    presets: CommandPreset[]
  ): PresetCapabilities | null {
    try {
      if (peer.startup_command?.trim()) {
        const inferred = inferPresetFromStartupCommand(presets, peer.startup_command)
        if (inferred.capabilities) return inferred.capabilities
      }
      return resolvePreset(this.db, peer.preset_id, presets).capabilities
    } catch {
      return null
    }
  }

  // Same-cwd CLIs share one session directory; serialize their initial spawn until each peer
  // binds its own startup transcript so concurrent crash recovery cannot swap session_ids.
  async withSameCwdStartupLock<T>(
    nodeId: string,
    taskId: string,
    cwd: string,
    run: () => Promise<T>
  ): Promise<T> {
    const cwdKey = this.normalizeCwdKey(cwd)
    const key = `${taskId}\0${cwdKey}`
    const previous = this.cwdStartupChains.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.cwdStartupChains.set(key, tail)
    await previous
    try {
      const deadline = Date.now() + STARTUP_SESSION_BIND_WINDOW_MS
      while (Date.now() < deadline && this.hasUnsettledSameCwdPeer(nodeId, taskId, cwdKey)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 60))
      }
      return await run()
    } finally {
      release()
      if (this.cwdStartupChains.get(key) === tail) this.cwdStartupChains.delete(key)
    }
  }

  stop(liveNode: LiveNode): void {
    clearTimer(liveNode, 'sessionFlushTimer')
    clearTimer(liveNode, 'promptProbeTimer')
    liveNode.sessionCapture?.stop()
    liveNode.abortCapture.abort()
  }
}
