import type { InterruptOutcome } from '../shared/interrupt.ts'
import {
  isCtrlEnterSeq,
  isCtrlNSeq,
  isCtrlSSeq,
  isCtrlXSeq,
  isDraftClearControlSeq,
  isKittyKeyReleaseSeq,
  isSubmitEnterSeq,
  isTerminalProtocolReply,
} from '../shared/terminal.ts'
import { DeferredPromptQueue } from './deferred-prompts.ts'
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessLines, extractHeadlessViewportText } from './headless-text.ts'
import { NodeInputWriter, PromptWaitPreemptedError } from './input-writer.ts'
import {
  interruptLiveNode,
  type SubmitPromptOutcome,
  submitUrgentPrompt,
  type UrgentInputHost,
} from './interrupt-delivery.ts'
import type { PtyOutputPipeline } from './pty-output.ts'
import type { PtyReadinessMonitor } from './pty-readiness.ts'
import {
  clearTimer,
  FLUSH_AFTER_SUBMIT_MS,
  INTERRUPT_RECHECK_MS,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
  QUIET_SETTLE_MS,
  syncComposingWatchdog,
} from './pty-types.ts'
import type { SessionBindingArbiter } from './session-binding.ts'
import { encodeTerminalKey, encodeTerminalKeySteps } from './terminal-keys.ts'
import { isDirectSubmitInput, UserInputTracker } from './user-input-tracker.ts'

const ESC = '\u001b'
const RUNNING_TURN_SETTLE_MS = 300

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
  readyTimeoutMs?: number
  strictReady?: boolean
  settleMs?: number
  verifySubmit?: boolean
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
      onDraftChange
    )
  }

  private clearSubmittedDraft(liveNode: LiveNode): void {
    const hadDraft = liveNode.promptDraft.length > 0 || liveNode.userDraftChars > 0
    clearTimer(liveNode, 'userIdleTimer')
    liveNode.promptDraft = ''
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

  attachWriter(liveNode: LiveNode, output: PtyOutputPipeline): void {
    const { proc } = liveNode
    liveNode.writer = new NodeInputWriter(
      {
        isAlive: () => isCurrentLiveNode(this.live, liveNode) && !liveNode.userStopped,
        write: (data) => proc.write(data),
        getOutputLength: () => liveNode.totalCharOffset,
        getOutputSince: (offset) => {
          const retained = liveNode.bufferChars
          const start = Math.max(0, offset - (liveNode.totalCharOffset - retained))
          if (start === 0) return output.bufferText(liveNode)
          return output.bufferTail(liveNode, Math.max(0, retained - start))
        },
        getTail: () => output.bufferTail(liveNode, 16384),
        getScreen: () => {
          this.screen.flushWrite(liveNode)
          return extractHeadlessViewportText(liveNode.headless)
        },
        isBracketedPasteEnabled: () => liveNode.headless.modes.bracketedPasteMode,
        onPromptSubmitted: (text, meta) => {
          if (!isCurrentLiveNode(this.live, liveNode)) return
          this.sessions.recordSubmittedPrompt(liveNode, text, meta)
          // The submit key consumed whatever draft was in the composer; clear it now so keystrokes
          // buffered across paste -> Enter replay onto a clean draft on releaseSubmitSection().
          this.clearSubmittedDraft(liveNode)
        },
      },
      liveNode.capabilities
    )
  }

  isUserTyping(nodeId: string): boolean {
    const liveNode = this.live.get(nodeId)
    if (!liveNode) return false
    return liveNode.userComposing || liveNode.userTyping
  }

  getDeferredPromptCount(nodeId: string): number {
    return this.live.get(nodeId)?.deferredPrompts.length ?? 0
  }

  setUserComposing(nodeId: string, composing: boolean): void {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) return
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

    if (options.interrupt) {
      return submitUrgentPrompt(this.urgentHost(), nodeId, liveNode, text, options)
    }

    const submitOptions = withRunningTurnSettle(liveNode, options)

    if (
      this.isUserTyping(nodeId) ||
      liveNode.deferredPrompts.length > 0 ||
      liveNode.flushingDeferred
    ) {
      return this.deferred.defer(liveNode, text, submitOptions, 'user_typing', 80)
    }

    let result: 'delivered' | 'queued' = 'delivered'
    await liveNode.writer.enqueue(async () => {
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) {
        throw new Error('Agent is not running; start it first')
      }
      if (submitOptions.direct) {
        const typing = this.isUserTyping(nodeId)
        if (typing || liveNode.writer.currentBlocker()) {
          result = this.deferred.defer(
            liveNode,
            text,
            submitOptions,
            typing ? 'user_typing' : 'interaction_blocked',
            500
          )
          return
        }
        submitOptions.onSending?.()
        const directResult = await liveNode.writer.submitPromptNow(text, { guardBlocker: true })
        if (directResult.blockedBy) {
          if (!directResult.pasted) {
            result = this.deferred.defer(liveNode, text, submitOptions, 'interaction_blocked', 500)
            return
          }
          submitOptions.onOutcome?.({
            delivery: 'queued',
            reason: 'pasted_before_blocker',
            written: true,
          })
          result = 'queued'
          return
        }
        this.markSubmitted(nodeId, liveNode)
        return
      }
      const deadline = Date.now() + (submitOptions.readyTimeoutMs ?? 8000)
      const maxAttempts = submitOptions.verifySubmit ? 3 : 1
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const remaining = Math.max(1000, deadline - Date.now())
        try {
          await liveNode.writer.waitForPrompt({
            timeoutMs: remaining,
            strictReady: submitOptions.strictReady,
            settleMs: submitOptions.settleMs,
            preemptible: true,
            onBlockerChange: submitOptions.onBlockerChange,
          })
        } catch (error) {
          if (!(error instanceof PromptWaitPreemptedError)) throw error
          if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) throw error
          result = this.deferred.defer(
            liveNode,
            text,
            submitOptions,
            'preempted',
            FLUSH_AFTER_SUBMIT_MS
          )
          return
        }
        if (this.isUserTyping(nodeId)) {
          result = this.deferred.defer(liveNode, text, submitOptions, 'user_typing', null)
          return
        }
        submitOptions.onSending?.()
        const submitResult = await liveNode.writer.submitPromptNow(text, {
          verifySubmit: submitOptions.verifySubmit,
          guardBlocker: true,
        })
        if (!submitResult.blockedBy) {
          this.markSubmitted(nodeId, liveNode)
          return
        }
        submitOptions.onBlockerChange?.(submitResult.blockedBy)
        if (submitResult.pasted || attempt === maxAttempts - 1) {
          throw new Error(
            `终端出现交互弹窗（${submitResult.blockedBy}），请在终端确认后重试发送接力`
          )
        }
      }
    })
    return result
  }

  interrupt(nodeId: string): Promise<InterruptOutcome> {
    return interruptLiveNode(this.urgentHost(), nodeId)
  }

  writeInput(nodeId: string, data: string): void {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running')
    if (data && !isTerminalProtocolReply(data) && !isKittyKeyReleaseSeq(data)) {
      liveNode.userInputSeq += 1
    }
    liveNode.writer.writeUserInput(data, () => {
      if (!isCurrentLiveNode(this.live, liveNode)) return
      const tracked = this.tracker.track(liveNode, data)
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

  async sendKeys(
    nodeId: string,
    input: { keys?: string[]; text?: string; submit?: boolean; delayMs?: number }
  ): Promise<{ sent_steps: number; screen_after: string }> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running; start it first')
    if (
      liveNode.userTyping ||
      liveNode.userComposing ||
      (liveNode.userDraftChars > 0 && Date.now() - liveNode.lastUserKeyAt < 1200)
    ) {
      throw new Error('用户正在该节点终端输入中，已取消代为按键，请稍后重试')
    }
    const keys = (input.keys ?? []).map((k) => k.trim()).filter(Boolean)
    const text = input.text ?? ''
    if (keys.length === 0 && !text) throw new Error('No keys or text provided')
    const delayMs = Math.max(20, Math.min(1000, Math.round(input.delayMs ?? 90)))
    const kittyFlags = this.screen.currentKittyFlags(liveNode)
    const enterKey = encodeTerminalKey('enter', false, kittyFlags)
    let sentSteps = 0

    const writeStep = async (data: string, waitMs: number) => {
      if (!isCurrentLiveNode(this.live, liveNode)) throw new Error('Agent is not running')
      liveNode.proc.write(data)
      sentSteps += 1
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    }

    const steps = encodeTerminalKeySteps(
      keys,
      liveNode.headless.modes.applicationCursorKeysMode,
      kittyFlags
    )
    for (const encoded of steps) {
      if (isCtrlNSeq(encoded) || isCtrlXSeq(encoded)) {
        this.sessions.noteSessionSwitchSignal(liveNode)
      }
      if (isCtrlXSeq(encoded)) {
        liveNode.pendingCtrlXAt = Date.now()
      } else if (isCtrlSSeq(encoded) || isCtrlEnterSeq(encoded) || isSubmitEnterSeq(encoded)) {
        liveNode.pendingCtrlXAt = 0
      }
      await writeStep(encoded, delayMs)
    }
    if (text) {
      const bracketed = text.includes('\n') && liveNode.headless.modes.bracketedPasteMode
      await writeStep(bracketed ? `${ESC}[200~${text}${ESC}[201~` : text, 120)
      if (input.submit !== false) {
        await writeStep(enterKey, delayMs)
        this.clearSubmittedDraft(liveNode)
        liveNode.lastSubmitAt = Date.now()
        this.sessions.recordSubmittedPrompt(liveNode, text)
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 450))
    if (!isCurrentLiveNode(this.live, liveNode)) {
      return { sent_steps: sentSteps, screen_after: '' }
    }
    this.screen.flushWrite(liveNode)
    await this.screen.waitForBarrier(liveNode, 1500)
    const screenAfter = extractHeadlessLines(liveNode.headless, 40)
    if (isCurrentLiveNode(this.live, liveNode)) {
      liveNode.activeOutputChars = 0
      await this.readiness.confirmInteractionAfterKeys(nodeId, liveNode, screenAfter)
      if (
        isCurrentLiveNode(this.live, liveNode) &&
        liveNode.deferredPrompts.length > 0 &&
        !this.isUserTyping(nodeId)
      ) {
        this.deferred.scheduleFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
      }
    }
    return { sent_steps: sentSteps, screen_after: screenAfter }
  }
}
