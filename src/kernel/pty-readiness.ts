import type { AgentNode, NodeStatus, RecoveryEntry } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { hasResumableSession, recoveryPriority, type StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { claimNodeSession } from './db-session-guard.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessLines, extractHeadlessViewportText } from './headless-text.ts'
import type { InteractivePromptMatch } from './interaction-labels.ts'
import { analyzeInputScreen, detectInteractivePrompt } from './interaction-prompt.ts'
import type { PtyLifecycle } from './pty-lifecycle.ts'
import {
  ACTIVE_STREAM_CHARS_THRESHOLD,
  clearTimer,
  isCurrentLiveNode,
  isPendingSessionSwitch,
  type LiveNode,
  type LiveNodeLookup,
  type PtyManagerEvents,
  QUIET_SETTLE_MS,
  RESIZE_REDRAW_WINDOW_MS,
  USER_ECHO_WINDOW_MS,
} from './pty-types.ts'
import { extractSessionIdFromCommand } from './session-capture.ts'

const LAST_ACTIVE_WRITE_THROTTLE_MS = 5000
const RUNNING_INTERACTION_CHECK_MS = 1500
const interactionKey = (prompt: InteractivePromptMatch | null): string | null =>
  prompt ? `${prompt.kind}\n${prompt.label}\n${prompt.excerpt}` : null

export const shouldAutoContinueNode = (input: {
  status: NodeStatus
  busyScreen: boolean
  readyPrompt: boolean
  hadInteraction: boolean
  hasResumableSession: boolean
  hasUnsentDraft?: boolean
}): boolean => {
  if (input.hadInteraction || input.hasUnsentDraft) return false
  if (!input.hasResumableSession) return false
  if (input.busyScreen) return true
  if (input.status === 'running' && !input.readyPrompt) return true
  return false
}

const isEchoOrResize = (liveNode: LiveNode, now: number): boolean =>
  liveNode.userComposing ||
  now - liveNode.lastUserKeyAt < USER_ECHO_WINDOW_MS ||
  now - liveNode.lastResizeAt < RESIZE_REDRAW_WINDOW_MS
const hasActiveOutput = (node: LiveNode, now: number): boolean =>
  node.status === 'idle' &&
  node.activeOutputChars >= ACTIVE_STREAM_CHARS_THRESHOLD &&
  !isEchoOrResize(node, now)

const hasDraftBeforeFirstTurn = (node: LiveNode): boolean =>
  Boolean(node.promptDraft || node.userDraftChars > 0) &&
  (node.status === 'starting' || (node.status === 'running' && node.lastSubmitAt === 0))

export class PtyReadinessMonitor {
  constructor(
    private readonly db: StudioDb,
    private readonly live: LiveNodeLookup,
    private readonly screen: HeadlessScreenManager,
    private readonly events: PtyManagerEvents,
    private readonly lifecycle?: PtyLifecycle
  ) {}

  setStatus(nodeId: string, status: NodeStatus, exitCode?: number | null, waiting = false): void {
    if (this.lifecycle?.isClosed) return
    const liveNode = this.live.get(nodeId)
    if (liveNode?.disposed) return
    const waitingChanged = liveNode && liveNode.claudeWaiting !== waiting
    if (liveNode) Object.assign(liveNode, { status, claudeWaiting: waiting })
    const node = this.db.getNodeStatus(nodeId)
    if (!node) return
    if (node.status === status && (exitCode === undefined || node.exit_code === exitCode)) {
      if (waitingChanged) this.events.onNodesChanged(node.task_id)
      return
    }
    this.db.updateNode(nodeId, {
      status,
      ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
      last_active_at: Date.now(),
    })
    this.events.onNodesChanged(node.task_id)
  }

  setInteraction(
    nodeId: string,
    liveNode: LiveNode,
    detected: InteractivePromptMatch | null
  ): InteractivePromptMatch | null {
    const previous = liveNode.activeInteraction
    liveNode.activeInteraction = detected
    const key = interactionKey(detected)
    if (key !== liveNode.lastInteractionKey) {
      liveNode.lastInteractionKey = key
      this.events.onInteractionChange?.(nodeId, detected, previous)
    }
    return detected
  }

  clearInteraction(nodeId: string, liveNode: LiveNode): void {
    this.setInteraction(nodeId, liveNode, null)
  }

  async confirmInteractionAfterKeys(
    nodeId: string,
    liveNode: LiveNode,
    firstScreen: string,
    confirmMs = 300
  ): Promise<void> {
    const isActive = () =>
      isCurrentLiveNode(this.live, liveNode) && !liveNode.userStopped && !liveNode.disposed
    const first = isActive() ? detectInteractivePrompt(firstScreen, { preRendered: true }) : null
    if (first) {
      await new Promise((resolve) => setTimeout(resolve, confirmMs))
      if (!isActive()) return
      this.screen.flushWrite(liveNode)
      await this.screen.waitForBarrier(liveNode, 500)
      if (!isActive()) return
      const secondScreen = extractHeadlessLines(liveNode.headless, 40)
      const second = detectInteractivePrompt(secondScreen, { preRendered: true })
      if (second && second.kind === first.kind && second.label === first.label) {
        this.setInteraction(nodeId, liveNode, second)
      }
    }
    if (isActive()) this.evaluateScreenStatus(nodeId, liveNode, 'quiet')
  }

  noteOutput(nodeId: string, liveNode: LiveNode, data: string): void {
    if (
      this.lifecycle?.isClosed ||
      !isCurrentLiveNode(this.live, liveNode) ||
      liveNode.userStopped ||
      liveNode.disposed
    ) {
      return
    }
    const now = Date.now()
    const liveStatus = liveNode.status
    if (liveStatus === 'stopped' || liveStatus === 'exited') {
      this.setStatus(nodeId, 'running', null)
    } else if (now - liveNode.lastStatusWrite > LAST_ACTIVE_WRITE_THROTTLE_MS) {
      liveNode.lastStatusWrite = now
      this.db.updateNode(nodeId, { last_active_at: now })
    }

    if (liveStatus === 'idle' && !liveNode.claudeWaiting && !isEchoOrResize(liveNode, now)) {
      liveNode.activeOutputChars += stripAnsi(data).replace(/\s+/g, '').length
    }
    if (!liveNode.activeCheckTimer) {
      const delay =
        liveStatus === 'idle' || liveStatus === 'starting'
          ? this.screen.activeCheckIntervalFor(nodeId)
          : RUNNING_INTERACTION_CHECK_MS
      liveNode.activeCheckTimer = setTimeout(() => {
        liveNode.activeCheckTimer = null
        this.evaluateScreenStatus(nodeId, liveNode, 'active')
      }, delay)
      liveNode.activeCheckTimer.unref?.()
    }
    this.scheduleQuietCheck(liveNode, QUIET_SETTLE_MS)
  }

  scheduleQuietCheck(liveNode: LiveNode, delayMs: number): void {
    clearTimer(liveNode, 'quietTimer')
    liveNode.quietTimer = setTimeout(() => {
      liveNode.quietTimer = null
      clearTimer(liveNode, 'activeCheckTimer')
      this.evaluateScreenStatus(liveNode.nodeId, liveNode, 'quiet')
    }, delayMs)
    liveNode.quietTimer.unref?.()
  }

  clearTimers(liveNode: LiveNode): void {
    clearTimer(liveNode, 'quietTimer')
    clearTimer(liveNode, 'activeCheckTimer')
    liveNode.sampledInteractionKey = null
    clearTimer(liveNode, 'userIdleTimer')
    clearTimer(liveNode, 'composingTimer')
    clearTimer(liveNode, 'flushTimer')
    clearTimer(liveNode, 'sessionFlushTimer')
    clearTimer(liveNode, 'promptProbeTimer')
  }

  evaluateScreenStatus(nodeId: string, liveNode: LiveNode, mode: 'active' | 'quiet'): void {
    const isActive = () =>
      !this.lifecycle?.isClosed &&
      isCurrentLiveNode(this.live, liveNode) &&
      !liveNode.userStopped &&
      !liveNode.disposed
    if (!isActive()) return
    this.screen.flushWrite(liveNode)
    const onParsed = () => {
      if (!isActive()) return
      const screen = extractHeadlessViewportText(liveNode.headless)
      const { prompt, busy, ready, claudeWaiting } = analyzeInputScreen(
        screen,
        liveNode.capabilities
      )
      // Require two matching prompt or ready frames during continuous redraws.
      const key =
        mode === 'active' && (prompt || ready) ? (interactionKey(prompt) ?? 'ready') : null
      if (key && key === liveNode.sampledInteractionKey)
        this.setInteraction(nodeId, liveNode, prompt)
      liveNode.sampledInteractionKey = key
      const now = Date.now()
      const currentStatus = liveNode.status
      const clearExitCode =
        currentStatus === 'starting' || currentStatus === 'stopped' || currentStatus === 'exited'

      if (busy) {
        if (mode === 'quiet') this.clearInteraction(nodeId, liveNode)
        liveNode.activeOutputChars = 0
        this.setStatus(nodeId, 'running', null)
        return
      }

      const waitingChanged =
        (ready || prompt || claudeWaiting) && claudeWaiting !== liveNode.claudeWaiting
      if (mode === 'active' && !waitingChanged) {
        if (!ready && hasActiveOutput(liveNode, now)) {
          liveNode.activeOutputChars = 0
          this.setStatus(nodeId, 'running', null)
        }
        return
      }

      if (ready || claudeWaiting) {
        if (mode === 'quiet') this.clearInteraction(nodeId, liveNode)
        liveNode.activeOutputChars = 0
        if (
          currentStatus === 'starting' ||
          !liveNode.hasCapturedSessionSinceStart ||
          isPendingSessionSwitch(liveNode.pendingSwitchAt, now)
        ) {
          liveNode.sessionCapture?.flushNow()
        }
        this.setStatus(nodeId, 'idle', clearExitCode ? null : undefined, claudeWaiting)
        return
      }

      if (mode === 'quiet') this.setInteraction(nodeId, liveNode, prompt)
      if (liveNode.claudeWaiting) this.setStatus(nodeId, currentStatus)
      // Cold-start drafts can suppress readiness before the first turn starts.
      if (!prompt && hasDraftBeforeFirstTurn(liveNode)) {
        this.setStatus(nodeId, 'idle', currentStatus === 'starting' ? null : undefined)
        return
      }
      if (clearExitCode) this.setStatus(nodeId, 'running', null)
    }
    try {
      liveNode.headless.write('', () => {
        try {
          onParsed()
        } catch {
          // Headless terminal or database may already be disposed during teardown.
        }
      })
    } catch {
      // Headless terminal may already be disposing.
    }
  }

  captureShutdownRecoverySnapshot(): RecoveryEntry[] {
    const now = Date.now()
    const entries: RecoveryEntry[] = []
    const buildEntry = (
      node: AgentNode,
      projectId: string,
      screen: {
        busyScreen: boolean
        readyPrompt: boolean
        hadInteraction: boolean
        hasUnsentDraft: boolean
      }
    ): RecoveryEntry => {
      const needsContinue = shouldAutoContinueNode({
        status: node.status,
        ...screen,
        hasResumableSession: hasResumableSession(node),
      })
      return {
        node_id: node.id,
        task_id: node.task_id,
        project_id: projectId,
        node_name: node.name,
        source: 'shutdown',
        was_status: node.status,
        needs_continue: needsContinue,
        had_interaction: screen.hadInteraction,
        session_id: node.session_id,
        priority: recoveryPriority(node, needsContinue),
        state: 'pending',
        error: null,
        captured_at: now,
        continued_at: null,
        updated_at: now,
      }
    }
    for (const [nodeId, liveNode] of this.live.entries()) {
      if (liveNode.userStopped) continue
      let node = this.db.getNode(nodeId)
      const task = node ? this.db.getTask(node.task_id) : undefined
      if (!node || !task) continue

      // Shutdown freezes glob-based capture: persist only the already-confirmed session_id (or an
      // explicit session flag in startup_command).
      if (!node.session_id) {
        const captured = extractSessionIdFromCommand(node.startup_command)
        if (captured && claimNodeSession(this.db, nodeId, captured).ok) {
          node = this.db.getNode(nodeId) ?? { ...node, session_id: captured }
        }
      }

      this.screen.flushWrite(liveNode)
      const screen = extractHeadlessViewportText(liveNode.headless)
      const {
        prompt,
        busy: busyScreen,
        ready,
        claudeWaiting,
      } = analyzeInputScreen(screen, liveNode.capabilities)
      entries.push(
        buildEntry(node, task.project_id, {
          busyScreen,
          readyPrompt: ready || claudeWaiting,
          hadInteraction: Boolean(liveNode.activeInteraction) || Boolean(prompt),
          hasUnsentDraft: Boolean(liveNode.promptDraft) || hasNodeDraft(this.db.db, nodeId),
        })
      )
    }
    // Nodes still awaiting the cwd lock / env / spawn have no live screen yet, but are launching.
    for (const nodeId of this.lifecycle?.startingNodeIds() ?? []) {
      if (this.live.has(nodeId)) continue
      const node = this.db.getNode(nodeId)
      const task = node ? this.db.getTask(node.task_id) : undefined
      if (!node || !task) continue
      const status = node.status === 'stopped' ? 'starting' : node.status
      entries.push(
        buildEntry({ ...node, status }, task.project_id, {
          busyScreen: status !== 'idle',
          readyPrompt: false,
          hadInteraction: false,
          hasUnsentDraft: hasNodeDraft(this.db.db, nodeId),
        })
      )
    }
    return entries
  }

  async waitUntilReadyForRecovery(
    liveNode: LiveNode,
    timeoutMs = 25000
  ): Promise<{
    ready: boolean
    reason?: 'stopped' | 'interaction' | 'user_input' | 'already_busy' | 'timeout'
  }> {
    const startedAt = Date.now()
    const baselineSeq = liveNode.userInputSeq

    try {
      await liveNode.writer.waitForPrompt({ timeoutMs, settleMs: 900 })
    } catch {
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) {
        return { ready: false, reason: 'stopped' }
      }
    }
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) {
      return { ready: false, reason: 'stopped' }
    }

    this.screen.flushWrite(liveNode)
    await this.screen.waitForBarrier(liveNode, 1000)
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) {
      return { ready: false, reason: 'stopped' }
    }
    const screen = extractHeadlessViewportText(liveNode.headless)
    const { prompt, busy, ready } = analyzeInputScreen(screen, liveNode.capabilities)
    if (liveNode.activeInteraction || prompt) {
      return { ready: false, reason: 'interaction' }
    }
    if (liveNode.userInputSeq > baselineSeq || liveNode.lastUserKeyAt > startedAt) {
      return { ready: false, reason: 'user_input' }
    }
    if (busy) return { ready: false, reason: 'already_busy' }
    if (!ready) return { ready: false, reason: 'timeout' }
    return { ready: true }
  }
}
