import type { ChatSessionSegment, ChatTimelineItem } from '../../shared/chat-types.ts'

export const mergeChatItems = (
  existing: readonly ChatTimelineItem[],
  incoming: readonly ChatTimelineItem[]
): ChatTimelineItem[] => {
  if (incoming.length === 0) return existing as ChatTimelineItem[]
  const map = new Map<string, ChatTimelineItem>()
  for (const item of existing) map.set(item.id, item)
  let changed = false
  for (const item of incoming) {
    const prev = map.get(item.id)
    if (prev !== item) changed = true
    map.set(item.id, item)
  }
  if (!changed) return existing as ChatTimelineItem[]
  return [...map.values()].sort((a, b) => a.seq - b.seq)
}

export const mergeChatSegments = (
  existing: readonly ChatSessionSegment[],
  incoming: readonly ChatSessionSegment[] | undefined
): ChatSessionSegment[] => {
  if (!incoming || incoming.length === 0) return existing as ChatSessionSegment[]
  const map = new Map(existing.map((s) => [s.id, s]))
  let changed = false
  for (const seg of incoming) {
    if (map.get(seg.id) !== seg) changed = true
    map.set(seg.id, seg)
  }
  if (!changed) return existing as ChatSessionSegment[]
  return [...map.values()].sort((a, b) => a.seq - b.seq)
}
