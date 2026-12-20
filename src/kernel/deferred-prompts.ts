import { PromptWaitPreemptedError } from './input-writer.ts'
import type { QueuedReason, SubmitPromptOutcome } from './interrupt-delivery.ts'
import {
  clearTimer,
  type DeferredPrompt,
  FLUSH_AFTER_SUBMIT_MS,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'

export interface DeferredSubmitCallbacks extends Omit<DeferredPrompt, 'text'> {
  onOutcome?: (outcome: SubmitPromptOutcome) => void
}

type DeliverOutcome = { status: 'sent' | 'deferred' } | { status: 'failed'; error: unknown }

const isTyping = (live: LiveNodeLookup, nodeId: string): boolean => {
  const liveNode = live.get(nodeId)
  return Boolean(liveNode && (liveNode.userComposing || liveNode.userTyping))
}

const isActive = (live: LiveNodeLookup, liveNode: LiveNode): boolean =>
  isCurrentLiveNode(live, liveNode) && !liveNode.userStopped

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
  }

  defer(
    liveNode: LiveNode,
    text: string,
    callbacks: DeferredSubmitCallbacks,
    reason: QueuedReason,
    delayMs: number | null
  ): 'queued' {
    const { onOutcome, ...prompt } = callbacks
    if (!isActive(this.live, liveNode)) {
      notifyFailed({ text, ...prompt }, new Error('Agent is not running'))
      onOutcome?.({ delivery: 'queued', reason, written: false })
      return 'queued'
    }
    liveNode.deferredPrompts.push({ text, ...prompt })
    if (delayMs !== null && !isTyping(this.live, liveNode.nodeId)) {
      this.scheduleFlush(liveNode.nodeId, delayMs)
    }
    onOutcome?.({ delivery: 'queued', reason, written: false })
    return 'queued'
  }

  failAll(liveNode: LiveNode, error: Error): void {
    for (const item of liveNode.deferredPrompts.splice(0)) notifyFailed(item, error)
  }

  private async flush(nodeId: string): Promise<void> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.userStopped || liveNode.flushingDeferred) return
    if (isTyping(this.live, nodeId)) return
    liveNode.flushingDeferred = true
    try {
      while (
        isActive(this.live, liveNode) &&
        liveNode.deferredPrompts.length > 0 &&
        !isTyping(this.live, nodeId)
      ) {
        const next = liveNode.deferredPrompts.shift()
        if (!next) break
        const outcome = await this.deliver(nodeId, liveNode, next)
        if (outcome.status === 'deferred') {
          if (!isActive(this.live, liveNode)) {
            notifyFailed(next, new Error('Agent is not running'))
            break
          }
          liveNode.deferredPrompts.unshift(next)
          if (!isTyping(this.live, nodeId)) this.scheduleFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
          break
        }
        if (outcome.status === 'failed') {
          notifyFailed(next, outcome.error)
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
      return await liveNode.writer.enqueue(async (): Promise<DeliverOutcome> => {
        if (!isActive(this.live, liveNode)) throw new Error('Agent is not running')
        if (isTyping(this.live, nodeId)) return { status: 'deferred' }
        await liveNode.writer.waitForPrompt({
          timeoutMs: item.readyTimeoutMs ?? 8000,
          strictReady: item.strictReady,
          settleMs: item.settleMs,
          onBlockerChange: item.onBlockerChange,
          preemptible: true,
        })
        if (isTyping(this.live, nodeId)) return { status: 'deferred' }
        item.onSending?.()
        const result = await liveNode.writer.submitPromptNow(item.text, {
          verifySubmit: item.verifySubmit,
          guardBlocker: true,
        })
        if (result.blockedBy) {
          item.onBlockerChange?.(result.blockedBy)
          if (result.pasted) {
            return {
              status: 'failed',
              error: new Error(`终端出现交互弹窗（${result.blockedBy}），已写入内容请人工确认`),
            }
          }
          return { status: 'deferred' }
        }
        this.markSubmitted(nodeId, liveNode)
        return { status: 'sent' }
      })
    } catch (error) {
      if (!isActive(this.live, liveNode)) return { status: 'failed', error }
      // Stay queued across urgent preemptions and while an interactive dialog remains open.
      if (error instanceof PromptWaitPreemptedError || liveNode.writer.currentBlocker()) {
        return { status: 'deferred' }
      }
      return { status: 'failed', error }
    }
  }
}
