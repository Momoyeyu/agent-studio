import type { ChatSessionSegment, ChatTimelineItem } from '../shared/types.ts'
import type { ParsedChatInvalidation, ParsedChatItem } from './chat-parser-utils.ts'

const turnKey = (segmentId: string, turnId: string): string => `${segmentId}:${turnId}`

const resolveTargets = (
  inv: ParsedChatInvalidation,
  orderedKeys: string[],
  toTurnKey: (id: string) => string
): Set<string> => {
  if (inv.turnIds && inv.turnIds.length > 0) {
    return new Set(inv.turnIds.map(toTurnKey))
  }
  const count = Math.max(1, inv.count ?? 1)
  return new Set(orderedKeys.slice(-count))
}

const clearStaleItem = (item: ChatTimelineItem, notice: string): ChatTimelineItem => {
  item.kind = 'system'
  item.text = notice
  delete item.tool
  delete item.deliveries
  delete item.outgoing
  delete item.divider
  delete item.error
  delete item.group_id
  delete item.turn_role
  delete item.truncated
  delete item.original_bytes
  return item
}

export class BranchInvalidationTracker {
  readonly invalidated = new Set<string>()
  private readonly orderedKeys: string[] = []
  private readonly turnByItemId = new Map<string, string>()

  noteMaterialized(segmentId: string, item: ChatTimelineItem, parsed: ParsedChatItem): void {
    if (!parsed.turnId || this.turnByItemId.has(item.id)) return
    const key = turnKey(segmentId, parsed.turnId)
    this.turnByItemId.set(item.id, key)
    if (this.orderedKeys[this.orderedKeys.length - 1] !== key) this.orderedKeys.push(key)
    if (this.orderedKeys.length > 512) this.orderedKeys.splice(0, this.orderedKeys.length - 512)
  }

  isInvalidated(segmentId: string, parsed: ParsedChatItem): boolean {
    return Boolean(parsed.turnId && this.invalidated.has(turnKey(segmentId, parsed.turnId)))
  }

  applyLive(
    segment: ChatSessionSegment,
    parsed: ParsedChatItem,
    items: ChatTimelineItem[],
    toolByUseId: Map<string, ChatTimelineItem>,
    enqueue: (item: ChatTimelineItem) => void
  ): boolean {
    const inv = parsed.invalidate
    if (!inv) return false
    const targets = resolveTargets(inv, this.orderedKeys, (id) => turnKey(segment.id, id))
    for (const key of targets) this.invalidated.add(key)
    this.pruneOrdered(targets)
    const stale = items.filter((item) => {
      const key = this.turnByItemId.get(item.id)
      return key !== undefined && targets.has(key)
    })
    if (stale.length === 0) return false
    stale.forEach((item, index) => {
      clearStaleItem(item, index === 0 ? parsed.text : '')
      for (const [useId, mapped] of toolByUseId) {
        if (mapped === item) toolByUseId.delete(useId)
      }
      enqueue(item)
    })
    return true
  }

  pruneWindow(segmentId: string, windowItems: readonly ParsedChatItem[]): ParsedChatItem[] {
    const order: string[] = []
    const out: ParsedChatItem[] = []
    for (const item of windowItems) {
      if (item.invalidate) {
        const targets = resolveTargets(item.invalidate, order, (id) => id)
        for (const key of targets) this.invalidated.add(turnKey(segmentId, key))
        for (let i = out.length - 1; i >= 0; i -= 1) {
          const prev = out[i]
          if (prev?.turnId && targets.has(prev.turnId)) out.splice(i, 1)
        }
        for (let i = order.length - 1; i >= 0; i -= 1) {
          if (targets.has(order[i] ?? '')) order.splice(i, 1)
        }
        out.push(item)
        continue
      }
      if (item.turnId) {
        if (this.invalidated.has(turnKey(segmentId, item.turnId))) continue
        if (order[order.length - 1] !== item.turnId) order.push(item.turnId)
      }
      out.push(item)
    }
    return out
  }

  private pruneOrdered(targets: Set<string>): void {
    for (let i = this.orderedKeys.length - 1; i >= 0; i -= 1) {
      if (targets.has(this.orderedKeys[i] ?? '')) this.orderedKeys.splice(i, 1)
    }
  }
}
