import type { InterruptOutcome } from '../shared/interrupt.ts'
import {
  isDraftClearControlSeq,
  isKittyKeyReleaseSeq,
  isTerminalProtocolReply,
} from '../shared/terminal.ts'
import { probeComposerDraft } from './composer-draft-probe.ts'
import { classifySubmitFailure, DeferredPromptQueue } from './deferred-prompts.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessViewportText } from './headless-text.ts'
import { NodeInputWriter } from './input-writer.ts'
import {
  interruptLiveNode,
  pastedBeforeBlockerError,
  type QueuedReason,
  type SubmitPromptOutcome,
  submitUrgentPrompt,
  type UrgentInputHost,
} from './interrupt-delivery.ts'
import { writeModelCommand, writeSlashCommand } from './pty-model-command.ts'
import type { PtyOutputPipeline } from './pty-output.ts'
import type { PtyReadinessMonitor } from './pty-readiness.ts'
import { type SendKeysInput, sendLiveNodeKeys } from './pty-send-keys.ts'
import {
  clearTimer,
  hasProtectedInput,
  INTERRUPT_RECHECK_MS,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
  QUIET_SETTLE_MS,
  syncComposingWatchdog,
} from './pty-types.ts'
import { interactionBlockedError, readRpcErrorFields, userTypingError } from './rpc-error.ts'
import type { SessionBindingArbiter } from './session-binding.ts'
import { isDirectSubmitInput, UserInputTracker } from './user-input-tracker.ts'

const RUNNING_TURN_SETTLE_MS = 300

const isUserTypingError = (error: unknown): boolean =>
  readRpcErrorFields(error).code === 'user_typing'

// A running turn can flash a ready-looking frame during spinner redraws (e.g. Kimi switching
// between its moon spinner and a tool box); require readiness to hold briefly so ordinary sends
// keep waiting instead of slipping into the CLI's mid-turn queue.
const withRunningTurnSettle = (
  liveNode: LiveNode,
  options: SubmitPromptOptions
): SubmitPromptOptions =>
  options.settleMs === undefined && liveNode.status === 'running' && liveNode.lastSubmitAt > 0
    ? { ...options, settleMs: RUNNING_TURN_SETTLE_MS }
    : options

export interface SubmitPromptOptions {
  // Human Chat sends write immediately so the CLI can queue/steer mid-turn; agent sends wait for ready.
  direct?: boolean
  interrupt?: boolean
  // `messages.id` of a direct user prompt, carried into the deferred queue for steer promotion.
  messageId?: string
  readyTimeoutMs?: number
  strictReady?: boolean
  settleMs?: number
  verifySubmit?: boolean | 'owned'
  onBlockerChange?: (reason: string | null) => void
  onSending?: () => void
  onDelivered?: () => void
  onFailed?: (error: unknown) => void
  onOutcome?: (outcome: SubmitPromptOutcome) => void
}

export class PtyInputController {
  private readonly tracker: UserInputTracker
  private readonly deferred: DeferredPromptQueue

  constructor(
    private readonly live: LiveNodeLookup,
    private readonly screen: HeadlessScreenManager,
    private readonly sessions: SessionBindingArbiter,
    private readonly readiness: PtyReadinessMonitor,
    private readonly onDraftChange?: (liveNode: LiveNode, kind: 'edit' | 'submit' | 'clear') => void
  ) {
    this.deferred = new DeferredPromptQueue(live, (nodeId, liveNode) =>
      this.markSubmitted(nodeId, liveNode)
    )
    this.tracker = new UserInputTracker(
      sessions,
      (entry) => isCurrentLiveNode(live, entry),
      (nodeId, delayMs) => this.deferred.scheduleFlush(nodeId, delayMs),
      onDraftChange,
      (entry) => this.hasScreenDraft(entry)
    )
  }

  private hasScreenDraft(liveNode: LiveNode): boolean {
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.disposed) return true
    this.screen.flushWrite(liveNode)
    return probeComposerDraft(liveNode.headless, { composerOnly: true }).hasDraft
  }

  private clearSubmittedDraft(liveNode: LiveNode): void {
    const hadDraft = liveNode.promptDraft.length > 0 || liveNode.userDraftChars > 0
    clearTimer(liveNode, 'userIdleTimer')
    liveNode.promptDraft = ''
    liveNode.draftCursor = 0
    liveNode.userDraftChars = 0
    liveNode.draftSlashCommand = false
    liveNode.userTyping = false
    if (hadDraft) this.onDraftChange?.(liveNode, 'submit')
  }

  private markSubmitted(nodeId: string, liveNode: LiveNode): void {
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
    // Keystrokes buffered during paste -> Enter (or typed during verifySubmit) land in the CLI
    // composer after the submit key; clearing here would drop them from draft tracking.
    if (!liveNode.writer.consumeUserTypedInLastSubmit()) this.clearSubmittedDraft(liveNode)
    liveNode.lastSubmitAt = Date.now()
    liveNode.activeOutputChars = 0
    this.readiness.setStatus(nodeId, 'running')
  }

  async sendRecoveryContinue(
    nodeId: string,
    expectedIncarnation: number | undefined,
    hasDraft: () => boolean
  ): Promise<boolean> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) return false
    if (expectedIncarnation !== undefined && liveNode.incarnation !== expectedIncarnation) {
      return false
    }
    return liveNode.writer.enqueue(async () => {
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return false
      const result = await liveNode.writer.submitPromptNow('continue', {
        verifySubmit: true,
        autoRecovery: true,
        beforePaste: ({ claudeWaiting }) => {
          if (claudeWaiting) return 'background_waiting'
          return hasProtectedInput(liveNode) || hasDraft() ? 'user_typing' : null
        },
      })
      if (
        (result.blockedBy && !result.submitted) ||
        !isCurrentLiveNode(this.live, liveNode) ||
        liveNode.userStopped
      ) {
        return false
      }
      liveNode.lastSubmitAt = Date.now()
      liveNode.activeOutputChars = 0
      this.readiness.setStatus(nodeId, 'running')
      return true
    })
  }

  attachWriter(liveNode: LiveNode, output: PtyOutputPipeline): void {
    const { proc } = liveNode
    liveNode.writer = new NodeInputWriter(
      {
        isAlive: () => isCurrentLiveNode(this.live, liveNode) && !liveNode.userStopped,
        write: (data) => proc.write(data),
        getOutputLength: () => liveNode.totalCharOffset,
        getOutputSince: (offset) => output.bufferSince(liveNode, offset),
        getTail: () => output.bufferTail(liveNode, 16384),
        getScreen: () => {
          if (!isCurrentLiveNode(this.live, liveNode) || liveNode.disposed) return ''
          this.screen.flushWrite(liveNode)
          return extractHeadlessViewportText(liveNode.headless)
        },
        syncScreen: () => this.screen.syncInputScreen(liveNode),
        hasPendingScreen: () =>
          liveNode.headlessWritesPending > 0 || liveNode.headlessChunks.length > 0,
        hasHumanInput: () => hasProtectedInput(liveNode),
        hasScreenDraft: () => this.hasScreenDraft(liveNode),
        isBracketedPasteEnabled: () => liveNode.headless.modes.bracketedPasteMode,
        onPromptSubmitted: (text, meta) => {
          if (!isCurrentLiveNode(this.live, liveNode)) return
          this.sessions.recordSubmittedPrompt(liveNode, text, meta)
          // The submit key consumed whatever draft was in the composer; clear it now so keystrokes
          // buffered across paste -> Enter replay onto a clean draft on releaseSubmitSection().
          this.clearSubmittedDraft(liveNode)
        },
        onPartialPaste: () => {
          liveNode.hasUnsubmittedPaste = true
        },
      },
      liveNode.capabilities
    )
  }

  isUserTyping(nodeId: string): boolean {
    const liveNode = this.live.get(nodeId)
    if (!liveNode) return false
    return hasProtectedInput(liveNode)
  }

  getDeferredPromptCount(nodeId: string): number {
    return this.live.get(nodeId)?.deferredPrompts.length ?? 0
  }

  claimDeferredPrompt(nodeId: string, messageId: string): Promise<boolean> {
    return this.deferred.claimByMessageId(nodeId, messageId)
  }

  setUserComposing(nodeId: string, composing: boolean): void {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) return
    if (composing && !liveNode.userComposing) liveNode.userInputSeq += 1
    liveNode.userComposing = composing
    syncComposingWatchdog(this.live, liveNode, composing, (id) => this.setUserComposing(id, false))
    if (composing) {
      liveNode.lastUserKeyAt = Date.now()
      clearTimer(liveNode, 'flushTimer')
      clearTimer(liveNode, 'userIdleTimer')
    } else {
      this.tracker.endComposing(liveNode)
    }
  }

  failDeferredPrompts(liveNode: LiveNode, error: Error): void {
    this.deferred.failAll(liveNode, error)
  }

  private urgentHost(): UrgentInputHost {
    return {
      live: this.live,
      deferred: this.deferred,
      readiness: this.readiness,
      isUserTyping: (nodeId) => this.isUserTyping(nodeId),
      markSubmitted: (nodeId, liveNode) => this.markSubmitted(nodeId, liveNode),
    }
  }

  async submitPrompt(
    nodeId: string,
    text: string,
    options: SubmitPromptOptions = {}
  ): Promise<'delivered' | 'queued'> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running; start it first')
    if (options.interrupt)
      return submitUrgentPrompt(this.urgentHost(), nodeId, liveNode, text, options)

    const submitOptions = withRunningTurnSettle(liveNode, options)
    const { writer } = liveNode
    const isActive = () => isCurrentLiveNode(this.live, liveNode) && !liveNode.userStopped
    const defer = (reason: QueuedReason, delay: number | null) =>
      this.deferred.defer(liveNode, text, submitOptions, reason, delay)

    // A human Chat send never waits behind agent traffic: preempt any agent send or deferred flush
    // polling waitForPrompt (it re-queues via PromptWaitPreemptedError); strictReady waits opt out.
    if (submitOptions.direct) writer.preemptWaits()
    return writer.enqueue(async (queuedEpoch) => {
      if (!isActive()) throw new Error('Agent is not running; start it first')
      const isProtected = hasProtectedInput(liveNode)
      if (isProtected && submitOptions.direct) throw userTypingError()
      const queuedBehind =
        !submitOptions.direct && (liveNode.deferredPrompts.length > 0 || liveNode.flushingDeferred)
      if (isProtected || queuedBehind) return defer('user_typing', 80)

      const deadline = Date.now() + (submitOptions.readyTimeoutMs ?? 8000)
      const maxAttempts = submitOptions.verifySubmit ? 3 : 1
      let partialPaste = false
      try {
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          writer.assertWaitCurrent(queuedEpoch)
          if (!submitOptions.direct) {
            await writer.waitForPrompt({
              timeoutMs: Math.max(1000, deadline - Date.now()),
              strictReady: submitOptions.strictReady,
              settleMs: submitOptions.settleMs,
              preemptible: !submitOptions.strictReady,
              queuedEpoch,
              onBlockerChange: submitOptions.onBlockerChange,
            })
          }
          const result = await writer.submitPromptNow(text, {
            verifySubmit: submitOptions.verifySubmit,
            guardBlocker: true,
            beforePaste: () => {
              submitOptions.onSending?.()
              writer.assertWaitCurrent(queuedEpoch)
              if (hasProtectedInput(liveNode)) return 'user_typing'
              return null
            },
          })
          if (!result.blockedBy || result.submitted) {
            this.markSubmitted(nodeId, liveNode)
            return 'delivered'
          }
          if (result.pasted) {
            partialPaste = true
            submitOptions.onBlockerChange?.(result.blockedBy)
            submitOptions.onOutcome?.({
              delivery: 'queued',
              reason: 'pasted_before_blocker',
              written: true,
            })
            submitOptions.onFailed?.(pastedBeforeBlockerError())
            return 'queued'
          }
          if (hasProtectedInput(liveNode)) {
            if (submitOptions.direct) throw userTypingError()
            return defer('user_typing', null)
          }
          if (submitOptions.direct) throw interactionBlockedError(result.blockedBy)
          if (!submitOptions.strictReady) return defer('interaction_blocked', 500)
          submitOptions.onBlockerChange?.(result.blockedBy)
          if (attempt === maxAttempts - 1) throw new Error(result.blockedBy)
        }
        throw new Error('等待终端就绪超时')
      } catch (error) {
        if (partialPaste || !isActive() || isUserTypingError(error)) throw error
        const retry = classifySubmitFailure(error, writer.currentBlocker(), submitOptions)
        if (retry) return defer(retry.reason, retry.delay)
        throw error
      }
    })
  }

  interrupt(nodeId: string): Promise<InterruptOutcome> {
    return interruptLiveNode(this.urgentHost(), nodeId)
  }

  async sendModelCommand(nodeId: string, model: string, isUnblocked: () => boolean): Promise<void> {
    const liveNode = this.requireRunningNode(nodeId)
    return writeModelCommand(liveNode, model, ...this.commandHooks(liveNode, isUnblocked))
  }

  async sendSlashCommand(nodeId: string, line: string, isUnblocked: () => boolean): Promise<void> {
    const liveNode = this.requireRunningNode(nodeId)
    return writeSlashCommand(liveNode, line, ...this.commandHooks(liveNode, isUnblocked))
  }

  private requireRunningNode(nodeId: string): LiveNode {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running')
    return liveNode
  }

  private commandHooks(
    liveNode: LiveNode,
    isUnblocked: () => boolean
  ): [() => boolean, () => void] {
    return [
      () => isCurrentLiveNode(this.live, liveNode) && isUnblocked(),
      () => {
        this.markSubmitted(liveNode.nodeId, liveNode)
        this.readiness.scheduleQuietCheck(liveNode, QUIET_SETTLE_MS)
      },
    ]
  }

  writeInput(nodeId: string, data: string): void {
    const liveNode = this.requireRunningNode(nodeId)
    if (data && !isTerminalProtocolReply(data) && !isKittyKeyReleaseSeq(data)) {
      liveNode.userInputSeq += 1
    }
    liveNode.writer.writeUserInput(data, () => {
      if (!isCurrentLiveNode(this.live, liveNode)) return
      const tracked = this.tracker.track(liveNode, data)
      if (tracked && liveNode.hasUnsubmittedPaste && !liveNode.writer.currentBlocker()) {
        liveNode.hasUnsubmittedPaste = false
      }
      if (tracked === 'submit' || isDirectSubmitInput(data)) {
        liveNode.lastSubmitAt = Date.now()
        liveNode.lastUserKeyAt = 0
        liveNode.activeOutputChars = 0
        this.readiness.setStatus(nodeId, 'running')
        // Ensure pressing Enter on an empty prompt (which may emit zero PTY bytes) settles back to idle.
        this.readiness.scheduleQuietCheck(liveNode, QUIET_SETTLE_MS)
      } else if (tracked === 'clear' || isDraftClearControlSeq(data)) {
        this.readiness.scheduleQuietCheck(liveNode, INTERRUPT_RECHECK_MS)
      }
    })
  }

  sendKeys(
    nodeId: string,
    input: SendKeysInput
  ): Promise<{ sent_steps: number; screen_after: string }> {
    return sendLiveNodeKeys(
      {
        live: this.live,
        screen: this.screen,
        sessions: this.sessions,
        readiness: this.readiness,
        deferred: this.deferred,
        clearSubmittedDraft: (liveNode) => this.clearSubmittedDraft(liveNode),
      },
      nodeId,
      input
    )
  }
}
