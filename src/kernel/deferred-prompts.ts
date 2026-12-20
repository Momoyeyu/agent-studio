import { PromptWaitPreemptedError } from './input-writer.ts'
import type { QueuedReason, SubmitPromptOutcome } from './interrupt-delivery.ts'
import {
  clearTimer,
  FLUSH_AFTER_SUBMIT_MS,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'

export interface DeferredSubmitCallbacks {
  onDelivered?: () => void
  onFailed?: (error: unknown) => void
  onOutcome?: (outcome: SubmitPromptOutcome) => void
}

const isTyping = (live: LiveNodeLookup, nodeId: string): boolean => {
  const liveNode = live.get(nodeId)
  return Boolean(liveNode && (liveNode.userComposing || liveNode.userTyping))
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
    liveNode.deferredPrompts.push({
      text,
      onDelivered: callbacks.onDelivered,
      onFailed: callbacks.onFailed,
    })
    if (delayMs !== null && !isTyping(this.live, liveNode.nodeId)) {
      this.scheduleFlush(liveNode.nodeId, delayMs)
    }
    callbacks.onOutcome?.({ delivery: 'queued', reason, written: false })
    return 'queued'
  }

  failAll(liveNode: LiveNode, error: Error): void {
    for (const item of liveNode.deferredPrompts.splice(0)) {
      try {
        item.onFailed?.(error)
      } catch {
        // Ignore callback failure during teardown.
      }
    }
  }

  private async flush(nodeId: string): Promise<void> {
    const liveNode = this.live.get(nodeId)
    if (!liveNode || liveNode.flushingDeferred || isTyping(this.live, nodeId)) return
    liveNode.flushingDeferred = true
    try {
      while (
        isCurrentLiveNode(this.live, liveNode) &&
        !liveNode.userStopped &&
        liveNode.deferredPrompts.length > 0 &&
        !isTyping(this.live, nodeId)
      ) {
        const next = liveNode.deferredPrompts.shift()
        if (!next) break
        const outcome = await this.deliver(nodeId, liveNode, next.text)
        if (outcome.status === 'deferred') {
          liveNode.deferredPrompts.unshift(next)
          if (!isTyping(this.live, nodeId)) this.scheduleFlush(nodeId, FLUSH_AFTER_SUBMIT_MS)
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

  private async deliver(
    nodeId: string,
    liveNode: LiveNode,
    text: string
  ): Promise<{ status: 'sent' | 'deferred' } | { status: 'failed'; error: unknown }> {
    try {
      const status = await liveNode.writer.enqueue(async () => {
        if (!isCurrentLiveNode(this.live, liveNode)) {
          throw new Error('Agent is not running')
        }
        if (isTyping(this.live, nodeId)) return 'deferred' as const
        await liveNode.writer.waitForPrompt(8000)
        if (isTyping(this.live, nodeId)) return 'deferred' as const
        await liveNode.writer.submitPromptNow(text)
        this.markSubmitted(nodeId, liveNode)
        return 'sent' as const
      })
      return { status }
    } catch (error) {
      // Stay queued across urgent preemptions and while an interactive dialog remains open.
      if (error instanceof PromptWaitPreemptedError || liveNode.writer.currentBlocker()) {
        return { status: 'deferred' }
      }
      return { status: 'failed', error }
    }
  }
}
