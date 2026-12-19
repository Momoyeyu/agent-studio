import { NOTIFICATION_COALESCE_MS, type NotificationBatchItem } from '../notification-batch.ts'
import type { NotificationTimers } from './ports.ts'

export interface TimerNotificationCoalescer {
  readonly size: number
  push: (item: NotificationBatchItem) => void
  flushNow: () => void
  cancel: () => void
}

/**
 * Timer-injected equivalent of `NotificationCoalescer` (src/shared/notification-batch.ts):
 * a decision supersedes a pending report for the same node, and a report never overrides a pending decision.
 */
export const createTimerNotificationCoalescer = (
  onFlush: (items: NotificationBatchItem[]) => void,
  timers: NotificationTimers,
  windowMs: number = NOTIFICATION_COALESCE_MS
): TimerNotificationCoalescer => {
  const pending = new Map<string, NotificationBatchItem>()
  let timer: unknown = null

  const clearTimer = () => {
    if (timer === null) return
    timers.clearTimeout(timer)
    timer = null
  }

  return {
    get size() {
      return pending.size
    },
    push: (item) => {
      if (item.kind === 'decision') pending.delete(`report:${item.node_id}`)
      else if (pending.has(`decision:${item.node_id}`)) return
      pending.set(`${item.kind}:${item.node_id}`, item)
      if (timer !== null) return
      timer = timers.setTimeout(() => {
        timer = null
        const items = [...pending.values()]
        if (items.length === 0) return
        pending.clear()
        onFlush(items)
      }, windowMs)
    },
    flushNow: () => {
      clearTimer()
      if (pending.size === 0) return
      const items = [...pending.values()]
      pending.clear()
      onFlush(items)
    },
    cancel: () => {
      clearTimer()
      pending.clear()
    },
  }
}
