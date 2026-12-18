import type { RecoverySettings } from '../shared/recovery-types.ts'
import { probeComposerDraft } from './composer-draft-probe.ts'
import type { StudioDb } from './db.ts'
import { hasResumableSession } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { extractHeadlessViewportText } from './headless-text.ts'
import { analyzeRenderedScreen } from './interaction-prompt.ts'
import {
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
  SESSION_SWITCH_WINDOW_MS,
} from './pty-types.ts'
import { findPersistentComposer } from './screen-activity.ts'

export interface AutoSleepOptions {
  checkIntervalMs?: number
  minResidencyMs?: number
  cooldownMs?: number
  userKeyGraceMs?: number
  now?: () => number
  debugLog?: (message: string) => void
}

export interface AutoSleepDeps {
  db: StudioDb
  liveNodes: LiveNodeLookup
  screen: {
    isFocusedNode(nodeId: string): boolean
    flushWrite(liveNode: LiveNode): void
  }
  lifecycle: {
    readonly isClosed: boolean
    readonly isShuttingDown: boolean
    canAutoRestart(nodeId: string): boolean
  }
  sessions: { hasProvisionalPeer(nodeId: string): boolean }
  wakes: { isWaking(nodeId: string): boolean }
  disconnects: { shouldRecoverOnIdle(nodeId: string): boolean }
  stopNode: (nodeId: string) => Promise<void>
  getSettings: () => RecoverySettings
}

const DEFAULT_CHECK_INTERVAL_MS = 15_000
const DEFAULT_MIN_RESIDENCY_MS = 60_000
const DEFAULT_COOLDOWN_MS = 60_000
const DEFAULT_USER_KEY_GRACE_MS = 5_000

const defaultDebugLog = (message: string): void => {
  console.error(message)
}

const hasPendingMessage = (db: StudioDb, nodeId: string): boolean =>
  Boolean(
    db
      .prepare("SELECT 1 FROM messages WHERE to_node_id = ? AND delivery = 'pending' LIMIT 1")
      .get(nodeId)
  )

const hasActiveRecovery = (db: StudioDb, nodeId: string): boolean =>
  Boolean(
    db
      .prepare(
        "SELECT 1 FROM recovery_entries WHERE node_id = ? AND state IN ('pending', 'starting') LIMIT 1"
      )
      .get(nodeId)
  )

const BACKGROUND_SHELL_RE =
  /\b\d+\s+shells?\s+still\s+running\b|·\s*\d+\s+shells?\s*·\s*↓\s*to\s+manage\b/i

// Claude keeps an idle main prompt while run_in_background shells are alive; only inspect the
// persistent status rows adjacent to the composer so historical transcript prose never blocks.
const hasBackgroundShell = (viewportText: string): boolean => {
  const nonEmpty = viewportText.split('\n').filter((line) => line.trim().length > 0)
  const composer = findPersistentComposer(nonEmpty)
  if (!composer) return false
  const above = nonEmpty.slice(Math.max(0, composer.top - 3), composer.top)
  const below = nonEmpty.slice(composer.bottom + 1)
  return [...above, ...below].some((line) => BACKGROUND_SHELL_RE.test(line))
}

export class AutoSleepController {
  private readonly checkIntervalMs: number
  private readonly minResidencyMs: number
  private readonly cooldownMs: number
  private readonly userKeyGraceMs: number
  private readonly now: () => number
  private readonly debugLog: (message: string) => void
  private readonly lastSleptAt = new Map<string, number>()
  private readonly lastBlockers = new Map<string, string | null>()
  private readonly sleeping = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private ticking: Promise<void> | null = null
  private disposed = false

  constructor(
    private readonly deps: AutoSleepDeps,
    options: AutoSleepOptions = {}
  ) {
    this.checkIntervalMs = Math.max(100, options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS)
    this.minResidencyMs = Math.max(0, options.minResidencyMs ?? DEFAULT_MIN_RESIDENCY_MS)
    this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS)
    this.userKeyGraceMs = Math.max(0, options.userKeyGraceMs ?? DEFAULT_USER_KEY_GRACE_MS)
    this.now = options.now ?? Date.now
    this.debugLog = options.debugLog ?? defaultDebugLog
  }

  start(): void {
    if (this.disposed || this.timer) return
    this.timer = setInterval(() => {
      void this.tick()
    }, this.checkIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  isSleeping(nodeId: string): boolean {
    return this.sleeping.has(nodeId)
  }

  tick(): Promise<void> {
    if (this.ticking) return this.ticking
    const run = this.runTick().finally(() => {
      if (this.ticking === run) this.ticking = null
    })
    this.ticking = run
    return run
  }

  checkBlocker(liveNode: LiveNode, now: number, ttlMs: number): string | null {
    const { db, screen, lifecycle } = this.deps
    const nodeId = liveNode.nodeId
    const node = db.getNode(nodeId)
    if (!node) return 'missing_node'
    if (node.keep_awake === 1) return 'keep_awake'
    if (node.user_stopped === 1 || liveNode.userStopped) return 'user_stopped'
    if (node.session_issue || !lifecycle.canAutoRestart(nodeId)) return 'session_issue'
    if ((node.exit_code ?? 0) !== 0 || (liveNode.exitCode ?? 0) !== 0) return 'nonzero_exit'
    if (screen.isFocusedNode(nodeId)) return 'focused'
    if (now - liveNode.startedAt < this.minResidencyMs) return 'min_residency'
    const sleptAt = this.lastSleptAt.get(nodeId)
    if (sleptAt !== undefined && now - sleptAt < this.cooldownMs) return 'cooldown'
    if (liveNode.status !== 'idle' || node.status !== 'idle') return 'not_idle'
    if (liveNode.quietTimer || now - liveNode.lastOutputAt < ttlMs) return 'output_active'
    if (
      liveNode.userComposing ||
      liveNode.userTyping ||
      liveNode.userDraftChars > 0 ||
      liveNode.promptDraft.trim() !== '' ||
      liveNode.draftSlashCommand
    ) {
      return 'key_draft'
    }
    if (liveNode.lastUserKeyAt > 0 && now - liveNode.lastUserKeyAt < this.userKeyGraceMs) {
      return 'recent_key'
    }
    if (hasNodeDraft(db.db, nodeId)) return 'stored_draft'
    return this.checkInflightAndScreen(liveNode, node.session_id, node.startup_command, now)
  }

  private checkInflightAndScreen(
    liveNode: LiveNode,
    sessionId: string | null,
    startupCommand: string | null,
    now: number
  ): string | null {
    const { db, screen, sessions, wakes, disconnects } = this.deps
    const nodeId = liveNode.nodeId
    if (wakes.isWaking(nodeId)) return 'waking'
    if (liveNode.deferredPrompts.length > 0 || liveNode.flushingDeferred) return 'deferred_prompt'
    if (liveNode.stopPromise) return 'stopping'
    if (hasPendingMessage(db, nodeId)) return 'pending_message'
    if (
      liveNode.pendingSwitchAt > 0 ||
      (liveNode.lastSessionSignalAt > 0 &&
        now - liveNode.lastSessionSignalAt < SESSION_SWITCH_WINDOW_MS)
    ) {
      return 'session_switch'
    }
    if (sessions.hasProvisionalPeer(nodeId)) return 'provisional_session'
    if (hasActiveRecovery(db, nodeId)) return 'recovery_active'
    if (disconnects.shouldRecoverOnIdle(nodeId)) return 'disconnect_pending'
    if (!hasResumableSession({ session_id: sessionId, startup_command: startupCommand })) {
      return 'session_unbound'
    }
    if (liveNode.boundSessionId && sessionId && liveNode.boundSessionId !== sessionId) {
      return 'session_arbitrating'
    }
    screen.flushWrite(liveNode)
    const viewportText = extractHeadlessViewportText(liveNode.headless)
    const analysis = analyzeRenderedScreen(viewportText, liveNode.capabilities)
    if (analysis.busy || analysis.prompt || !analysis.ready) return 'screen_busy_or_prompt'
    if (hasBackgroundShell(viewportText)) return 'background_shell'
    return probeComposerDraft(liveNode.headless).hasDraft ? 'screen_draft' : null
  }

  private noteBlocker(nodeId: string, current: string | null): void {
    const hadPrevious = this.lastBlockers.has(nodeId)
    const previous = this.lastBlockers.get(nodeId) ?? null
    if (hadPrevious && previous === current) return
    this.lastBlockers.set(nodeId, current)
    if (!hadPrevious && current === null) return
    try {
      this.debugLog(
        `[auto-sleep] debug blocker node=${nodeId} ${previous ?? 'null'} -> ${current ?? 'null'}`
      )
    } catch {
      // Debug logging must never affect reclamation.
    }
  }

  private pruneBlockers(): void {
    for (const nodeId of this.lastBlockers.keys()) {
      if (!this.deps.liveNodes.has(nodeId)) this.lastBlockers.delete(nodeId)
    }
  }

  private async runTick(): Promise<void> {
    const { lifecycle, liveNodes, stopNode } = this.deps
    if (this.disposed || lifecycle.isClosed || lifecycle.isShuttingDown) return
    this.pruneBlockers()
    const ttlMinutes = this.deps.getSettings().auto_sleep_idle_minutes ?? 10
    if (!(ttlMinutes > 0)) return
    const ttlMs = ttlMinutes * 60_000
    const now = this.now()
    for (const liveNode of [...liveNodes.values()]) {
      if (this.disposed || lifecycle.isClosed || lifecycle.isShuttingDown) return
      if (!isCurrentLiveNode(liveNodes, liveNode) || this.sleeping.has(liveNode.nodeId)) continue
      const blocker = this.checkBlocker(liveNode, now, ttlMs)
      this.noteBlocker(liveNode.nodeId, blocker)
      if (blocker) continue
      this.sleeping.add(liveNode.nodeId)
      this.lastSleptAt.set(liveNode.nodeId, now)
      try {
        if (isCurrentLiveNode(liveNodes, liveNode)) await stopNode(liveNode.nodeId)
      } catch {
        // Best-effort reclamation: a failed teardown leaves the node live for the next cycle.
      } finally {
        this.sleeping.delete(liveNode.nodeId)
      }
    }
  }
}
