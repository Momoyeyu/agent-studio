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
import type { HeadlessScreenManager } from './headless-screen.ts'
import { extractHeadlessLines, extractHeadlessViewportText } from './headless-text.ts'
import { NodeInputWriter } from './input-writer.ts'
import type { PtyOutputPipeline } from './pty-output.ts'
import type { PtyReadinessMonitor } from './pty-readiness.ts'
import {
  clearComposing,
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
}

export class PtyInputController {
  private readonly tracker: UserInputTracker

  constructor(
    private readonly live: LiveNodeLookup,
    private readonly screen: HeadlessScreenManager,
    private readonly sessions: SessionBindingArbiter,
    private readonly readiness: PtyReadinessMonitor,
    private readonly onDraftChange?: (liveNode: LiveNode, kind: 'edit' | 'submit' | 'clear') => void
  ) {
    this.tracker = new UserInputTracker(
      sessions,
      (entry) => isCurrentLiveNode(live, entry),
      (nodeId, delayMs) => this.scheduleDeferredFlush(nodeId, delayMs),
      onDraftChange
    )
  }

  private clearSubmittedDraft(liveNode: LiveNode): void {
    const hadDraft = liveNode.promptDraft.length > 0 || liveNode.userDraftChars > 0
    liveNode.promptDraft = ''
    liveNode.userDraftChars = 0
    if (hadDraft) this.onDraftChange?.(liveNode, 'submit')
  }

  private markSubmitted(nodeId: string, liveNode: LiveNode): void {
    this.clearSubmittedDraft(liveNode)
    liveNode.lastSubmitAt = Date.now()
    liveNode.activeOutputChars = 0
    this.readiness.setStatus(nodeId, 'running')
  }

  attachWriter(liveNode: LiveNode, output: PtyOutputPipeline): void {
    const { proc } = liveNode
    liveNode.writer = new NodeInputWriter(
      {
        isAlive: () => isCurrentLiveNode(this.live, liveNode),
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

  private scheduleDeferredFlush(nodeId: string, delayMs: number): void {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.deferredPrompts.length === 0) return
    clearTimer(liveNode, 'flushTimer')
    liveNode.flushTimer = setTimeout(() => {
      liveNode.flushTimer = null
      void this.flushDeferredPrompts(nodeId)
    }, delayMs)
  }

  private enqueueDeferred(liveNode: LiveNode, text: string, options: SubmitPromptOptions): void {
    liveNode.deferredPrompts.push({
      text,
      onDelivered: options.onDelivered,
      onFailed: options.onFailed,
    })
  }

  private async flushDeferredPrompts(nodeId: string): Promise<void> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.flushingDeferred) return
    if (this.isUserTyping(nodeId)) return
    liveNode.flushingDeferred = true
    try {
      while (
        isCurrentLiveNode(this.live, liveNode) &&
        !liveNode.userStopped &&
        liveNode.deferredPrompts.length > 0 &&
        !this.isUserTyping(nodeId)
      ) {
        const next = liveNode.deferredPrompts.shift()
        if (!next) break
        const outcome = await this.deliverDeferred(nodeId, liveNode, next.text)
        if (outcome.status === 'deferred') {
          liveNode.deferredPrompts.unshift(next)
          break
        }
        try {
          if (outcome.status === 'sent') next.onDelivered?.()
          else if (outcome.status === 'failed') next.onFailed?.(outcome.error)
        } catch {
          // Ignore callback failure during teardown.
        }
      }
    } finally {
      liveNode.flushingDeferred = false
    }
  }

  private async deliverDeferred(
    nodeId: string,
    liveNode: LiveNode,
    text: string
  ): Promise<{ status: 'sent' | 'deferred' } | { status: 'failed'; error: unknown }> {
    try {
      const status = await liveNode.writer.enqueue(async () => {
        if (!isCurrentLiveNode(this.live, liveNode)) {
          throw new Error('Agent is not running')
        }
        if (this.isUserTyping(nodeId)) return 'deferred' as const
        await liveNode.writer.waitForPrompt(8000)
        if (this.isUserTyping(nodeId)) return 'deferred' as const
        await liveNode.writer.submitPromptNow(text)
        this.markSubmitted(nodeId, liveNode)
        return 'sent' as const
      })
      return { status }
    } catch (error) {
      return { status: 'failed', error }
    }
  }

  failDeferredPrompts(liveNode: LiveNode, error: Error): void {
    for (const item of liveNode.deferredPrompts.splice(0)) {
      try {
        item.onFailed?.(error)
      } catch {
        // Ignore callback failure during teardown.
      }
    }
  }

  async submitPrompt(
    nodeId: string,
    text: string,
    options: SubmitPromptOptions = {}
  ): Promise<'delivered' | 'queued'> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) throw new Error('Agent is not running; start it first')

    if (!options.interrupt && (this.isUserTyping(nodeId) || liveNode.deferredPrompts.length > 0)) {
      this.enqueueDeferred(liveNode, text, options)
      if (!this.isUserTyping(nodeId)) {
        this.scheduleDeferredFlush(nodeId, 80)
      }
      return 'queued'
    }

    if (options.interrupt) {
      this.clearSubmittedDraft(liveNode)
      liveNode.userTyping = false
      clearComposing(liveNode)
    }

    let result: 'delivered' | 'queued' = 'delivered'
    await liveNode.writer.enqueue(async () => {
      if (!isCurrentLiveNode(this.live, liveNode)) {
        throw new Error('Agent is not running; start it first')
      }
      if (options.direct && !options.interrupt) {
        if (this.isUserTyping(nodeId) || liveNode.writer.currentBlocker()) {
          this.enqueueDeferred(liveNode, text, options)
          if (!this.isUserTyping(nodeId)) this.scheduleDeferredFlush(nodeId, 500)
          result = 'queued'
          return
        }
        options.onSending?.()
        await liveNode.writer.submitPromptNow(text)
        this.markSubmitted(nodeId, liveNode)
        return
      }
      if (options.interrupt) {
        liveNode.writer.writeRaw('\u001b')
        await new Promise((r) => setTimeout(r, 300))
      }
      const deadline = Date.now() + (options.readyTimeoutMs ?? 8000)
      const maxAttempts = options.verifySubmit ? 3 : 1
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const remaining = Math.max(1000, deadline - Date.now())
        await liveNode.writer.waitForPrompt({
          timeoutMs: remaining,
          strictReady: options.strictReady,
          settleMs: options.settleMs,
          onBlockerChange: options.onBlockerChange,
        })
        if (!options.interrupt && this.isUserTyping(nodeId)) {
          this.enqueueDeferred(liveNode, text, options)
          result = 'queued'
          return
        }
        options.onSending?.()
        const submitResult = await liveNode.writer.submitPromptNow(text, {
          verifySubmit: options.verifySubmit,
        })
        if (!submitResult.blockedBy) {
          this.markSubmitted(nodeId, liveNode)
          return
        }
        options.onBlockerChange?.(submitResult.blockedBy)
        if (attempt === maxAttempts - 1) {
          throw new Error(
            `终端出现交互弹窗（${submitResult.blockedBy}），请在终端确认后重试发送接力`
          )
        }
      }
    })
    return result
  }

  async interrupt(nodeId: string): Promise<void> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) return
    liveNode.userDraftChars = 0
    liveNode.userTyping = false
    clearComposing(liveNode)
    await liveNode.writer.interrupt()
    if (!isCurrentLiveNode(this.live, liveNode)) return
    this.readiness.evaluateScreenStatus(nodeId, liveNode, 'quiet')
    this.readiness.scheduleQuietCheck(liveNode, INTERRUPT_RECHECK_MS)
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
        this.scheduleDeferredFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
      }
    }
    return { sent_steps: sentSteps, screen_after: screenAfter }
  }
}
