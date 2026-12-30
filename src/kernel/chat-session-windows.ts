import type { ChatSessionSegment } from '../shared/types.ts'
import type { SegmentCursor } from './chat-history-cursor.ts'
import type { ParsedChatItem } from './chat-parsers.ts'

const MAX_SKIPPED_WINDOWS = 64

export interface EntryWindow {
  from: number | null
  until: number | null
}

const sessionKey = (segment: ChatSessionSegment): string | null =>
  segment.session_id
    ? `${segment.base_preset_id ?? segment.preset_id}\u0000${segment.session_id}`
    : null

export const sharedSessionWindows = (
  segments: readonly ChatSessionSegment[]
): Map<string, EntryWindow> => {
  const groups = new Map<string, ChatSessionSegment[]>()
  for (const segment of segments) {
    const key = sessionKey(segment)
    if (!key) continue
    const group = groups.get(key)
    if (group) group.push(segment)
    else groups.set(key, [segment])
  }
  const windows = new Map<string, EntryWindow>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    let start = Number.NEGATIVE_INFINITY
    const starts = group.map((segment) => {
      start = Math.max(start, segment.started_at)
      return start
    })
    group.forEach((segment, index) => {
      windows.set(segment.id, {
        from: index > 0 ? (starts[index] ?? null) : null,
        until: starts[index + 1] ?? null,
      })
    })
  }
  return windows
}

const timeOf = (item: ParsedChatItem): number | null =>
  typeof item.created_at === 'number' && Number.isFinite(item.created_at) ? item.created_at : null

export interface OwnedEntries {
  items: ParsedChatItem[]
  older: boolean
  newer: boolean
}

export const ownEntries = (
  items: readonly ParsedChatItem[],
  window: EntryWindow,
  isLiveTail = false
): OwnedEntries => {
  let carried: number | null = null
  const times = items.map((item) => {
    carried = timeOf(item) ?? carried
    return carried
  })
  const lead = times.find((time) => time !== null) ?? null
  if (lead === null) {
    const isOwner = isLiveTail || window.from === null
    return { items: isOwner ? [...items] : [], older: false, newer: !isOwner && items.length > 0 }
  }
  const owned: OwnedEntries = { items: [], older: false, newer: false }
  items.forEach((item, index) => {
    const at = times[index] ?? lead
    if (at !== null && window.from !== null && at < window.from) owned.older = true
    else if (at !== null && window.until !== null && at >= window.until) owned.newer = true
    else owned.items.push(item)
  })
  return owned
}

export class SessionWindows {
  private windows: Map<string, EntryWindow> | null = null
  private readonly untimed = new Map<string, string>()

  constructor(private readonly segments: () => readonly ChatSessionSegment[]) {}

  invalidate(): void {
    this.windows = null
  }

  private windowOf(segmentId: string): EntryWindow | undefined {
    this.windows ??= sharedSessionWindows(this.segments())
    return this.windows.get(segmentId)
  }

  ownLive(segmentId: string, items: ParsedChatItem[]): ParsedChatItem[] {
    const window = items.length > 0 ? this.windowOf(segmentId) : undefined
    return window ? ownEntries(items, window, true).items : items
  }

  private untimedKey(segment: ChatSessionSegment, parsed: ParsedChatItem): string | null {
    if (timeOf(parsed) !== null || !this.windowOf(segment.id)) return null
    return `${sessionKey(segment)}\u0000${parsed.sourceId}`
  }

  renderedUntimed(segment: ChatSessionSegment, parsed: ParsedChatItem): string | undefined {
    const key = this.untimedKey(segment, parsed)
    return key ? this.untimed.get(key) : undefined
  }

  noteRendered(segment: ChatSessionSegment, parsed: ParsedChatItem, itemId: string): void {
    const key = this.untimedKey(segment, parsed)
    if (key && !this.untimed.has(key)) this.untimed.set(key, itemId)
  }

  readOwned(
    cursor: Pick<SegmentCursor, 'segmentId' | 'reachedStart'>,
    read: () => ParsedChatItem[]
  ): ParsedChatItem[] {
    const window = this.windowOf(cursor.segmentId)
    for (let skipped = 0; skipped <= MAX_SKIPPED_WINDOWS; skipped += 1) {
      const items = read()
      if (!window) return items
      const owned = ownEntries(items, window)
      if (owned.older) cursor.reachedStart = true
      if (owned.items.length > 0 || !owned.newer || cursor.reachedStart) return owned.items
    }
    return []
  }
}
