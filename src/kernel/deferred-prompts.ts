import { PromptWaitPreemptedError } from './input-writer.ts'
import { pastedBeforeBlockerError, type QueuedReason } from './interrupt-delivery.ts'
import {
  clearTimer,
  type DeferredPrompt,
  FLUSH_AFTER_SUBMIT_MS,
  hasProtectedInput,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'
import { interactionBlockedError } from './rpc-error.ts'
import { SCREEN_PENDING } from './screen-pending.ts'

type DeliverOutcome =
  | { status: 'sent' | 'deferred' | 'cancelled' }
  | { status: 'failed'; error: unknown }
  | { status: 'partial'; blocker: string }

// A queued prompt must always own a retry timer, even while the user holds protected input;
// otherwise a draft cleared by an unhooked path would leave it wedged forever.
const TYPING_RECHECK_MS = 1000

const isTyping = (live: LiveNodeLookup, nodeId: string): boolean => {
  const liveNode = live.get(nodeId)
  return Boolean(liveNode && hasProtectedInput(liveNode))
}

const isActive = (live: LiveNodeLookup, liveNode: LiveNode): boolean =>
  isCurrentLiveNode(live, liveNode) && !liveNode.userStopped

// Decides whether a failed submit re-queues: urgent preemption or an open dialog keeps an ordinary
// send queued, while a human direct send fails fast so the user sees why nothing was sent.
export const classifySubmitFailure = (
  error: unknown,
  blocker: string | null,
  options: { direct?: boolean; strictReady?: boolean }
): { reason: QueuedReason; delay: number } | null => {
  if (error instanceof PromptWaitPreemptedError)
    return { reason: 'preempted', delay: FLUSH_AFTER_SUBMIT_MS }
  if (!blocker || blocker === SCREEN_PENDING) return null
  if (options.direct) throw interactionBlockedError(blocker)
  if (options.strictReady) return null
  return { reason: 'interaction_blocked', delay: 500 }
}

const notifyFailed = (item: DeferredPrompt, error: unknown): void => {
  try {
    item.onFailed?.(error)
  } catch {
    // Ignore callback failure during teardown.
  }
}

export class DeferredPromptQueue {
  constructor(
    private readonly live: LiveNodeLookup,
    private readonly markSubmitted: (nodeId: string, liveNode: LiveNode) => void
  ) {}

  scheduleFlush(nodeId: string, delayMs: number): void {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.deferredPrompts.length === 0) return
    clearTimer(liveNode, 'flushTimer')
    liveNode.flushTimer = setTimeout(() => {
      liveNode.flushTimer = null
      void this.flush(nodeId)
    }, delayMs)
    liveNode.flushTimer.unref?.()
  }

  defer(
    liveNode: LiveNode,
    text: string,
    callbacks: Omit<DeferredPrompt, 'text'>,
    reason: QueuedReason,
    delayMs: number | null
  ): 'queued' {
    if (!isActive(this.live, liveNode)) {
      notifyFailed({ text, ...callbacks }, new Error('Agent is not running'))
      callbacks.onOutcome?.({ delivery: 'queued', reason, written: false })
      return 'queued'
    }
    liveNode.deferredPrompts.push({ text, ...callbacks })
    const typing = isTyping(this.live, liveNode.nodeId)
    this.scheduleFlush(liveNode.nodeId, typing ? TYPING_RECHECK_MS : (delayMs ?? TYPING_RECHECK_MS))
    callbacks.onOutcome?.({ delivery: 'queued', reason, written: false })
    return 'queued'
  }

  failAll(liveNode: LiveNode, error: Error): void {
    for (const item of liveNode.deferredPrompts.splice(0)) notifyFailed(item, error)
  }

  /**
   * Atomically removes a still-queued prompt so a steer promotion can own its delivery.
   * Runs inside `writer.enqueue`, the same queue `deliver` uses, so a flush that already shifted
   * the entry either completes first (and this returns false) or sees `claimed` and skips it.
   */
  claimByMessageId(nodeId: string, messageId: string): Promise<boolean> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped) return Promise.resolve(false)
    return liveNode.writer.enqueue(async () => {
      if (!isActive(this.live, liveNode)) return false
      const index = liveNode.deferredPrompts.findIndex((item) => item.messageId === messageId)
      if (index === -1) return false
      const [claimed] = liveNode.deferredPrompts.splice(index, 1)
      if (!claimed) return false
      claimed.claimed = true
      if (liveNode.deferredPrompts.length === 0) clearTimer(liveNode, 'flushTimer')
      return true
    })
  }

  private async flush(nodeId: string): Promise<void> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped || liveNode.flushingDeferred) return
    if (isTyping(this.live, nodeId)) {
      this.scheduleFlush(nodeId, TYPING_RECHECK_MS)
      return
    }
    liveNode.flushingDeferred = true
    try {
      while (
        isActive(this.live, liveNode) &&
        liveNode.deferredPrompts.length > 0 &&
        !isTyping(this.live, nodeId)
      ) {
        const next = liveNode.deferredPrompts.shift()
        if (!next) break
        liveNode.activeDeferred = next
        let outcome: DeliverOutcome
        try {
          outcome = await this.deliver(nodeId, liveNode, next)
        } finally {
          if (liveNode.activeDeferred === next) liveNode.activeDeferred = null
        }
        // A steer promotion claimed this entry and owns its outcome; never fire its callbacks.
        if (outcome.status === 'cancelled') continue
        if (outcome.status === 'deferred') {
          if (!isActive(this.live, liveNode)) {
            notifyFailed(next, new Error('Agent is not running'))
            break
          }
          liveNode.deferredPrompts.unshift(next)
          this.scheduleFlush(
            nodeId,
            isTyping(this.live, nodeId) ? TYPING_RECHECK_MS : FLUSH_AFTER_SUBMIT_MS
          )
          break
        }
        if (outcome.status === 'failed') {
          notifyFailed(next, outcome.error)
          continue
        }
        if (outcome.status === 'partial') {
          try {
            next.onOutcome?.({ delivery: 'queued', reason: 'pasted_before_blocker', written: true })
            next.onBlockerChange?.(outcome.blocker)
          } catch {
            // A notification failure cannot retry a prompt whose bytes already reached the PTY.
          }
          notifyFailed(next, pastedBeforeBlockerError())
          continue
        }
        try {
          next.onDelivered?.()
        } catch {
          // Ignore callback failure during teardown.
        }
      }
    } finally {
      liveNode.flushingDeferred = false
    }
  }

  private async deliver(
    nodeId: string,
    liveNode: LiveNode,
    item: DeferredPrompt
  ): Promise<DeliverOutcome> {
    try {
      return await liveNode.writer.enqueue(async (queuedEpoch): Promise<DeliverOutcome> => {
        if (item.claimed) return { status: 'cancelled' }
        if (!isActive(this.live, liveNode)) throw new Error('Agent is not running')
        if (isTyping(this.live, nodeId)) return { status: 'deferred' }
        if (!item.direct) {
          await liveNode.writer.waitForPrompt({
            timeoutMs: item.readyTimeoutMs ?? 8000,
            strictReady: item.strictReady,
            settleMs: item.settleMs,
            onBlockerChange: item.onBlockerChange,
            preemptible: true,
            queuedEpoch,
          })
        }
        if (isTyping(this.live, nodeId)) return { status: 'deferred' }
        const result = await liveNode.writer.submitPromptNow(item.text, {
          verifySubmit: item.verifySubmit,
          guardBlocker: true,
          beforePaste: (screen) => {
            item.onSending?.()
            liveNode.writer.assertWaitCurrent(queuedEpoch)
            if (
              isTyping(this.live, nodeId) ||
              (item.protectVisibleDraft && liveNode.writer.hasVisibleDraft(screen))
            )
              return 'user_typing'
            return null
          },
        })
        if (result.blockedBy && !result.submitted) {
          if (result.pasted) return { status: 'partial', blocker: result.blockedBy }
          item.onBlockerChange?.(result.blockedBy)
          if (item.direct) {
            return { status: 'failed', error: interactionBlockedError(result.blockedBy) }
          }
          return { status: 'deferred' }
        }
        this.markSubmitted(nodeId, liveNode)
        return { status: 'sent' }
      })
    } catch (error) {
      if (!isActive(this.live, liveNode)) return { status: 'failed', error }
      const blocker = liveNode.writer.currentBlocker()
      // Stay queued across urgent preemptions and while an interactive dialog remains open;
      // a redraw alone (SCREEN_PENDING) must not loop the queue forever.
      if (error instanceof PromptWaitPreemptedError || (blocker && blocker !== SCREEN_PENDING)) {
        return { status: 'deferred' }
      }
      return { status: 'failed', error }
    }
  }
}
