import type { ChatSessionSegment } from '../shared/types.ts'
import type { SegmentCursor } from './chat-history-cursor.ts'
import type { ParsedChatItem } from './chat-parsers.ts'

// Bounds one read while it skips entries that later segments of a shared session own.
const MAX_SKIPPED_WINDOWS = 64

/**
 * Ownership rule for one native session resumed by several segments of a node (a `return`, or an
 * older `resume` of an earlier session). Every segment reads the same transcript, so each entry is
 * rendered once, under the last of those segments that started at or before the entry's own
 * timestamp; entries older than the first such segment stay with it. The rule needs only parsed
 * `created_at` values and persisted `started_at` values, so it holds for JSONL, JSON and SQLite
 * sources alike and survives kernel restarts. A segment whose session no other segment shares owns
 * its whole transcript, exactly as before.
 */
export interface EntryWindow {
  /** Inclusive lower bound, `null` for the first segment of the session. */
  from: number | null
  /** Exclusive upper bound, `null` for the newest segment of the session. */
  until: number | null
}

const sessionKey = (segment: ChatSessionSegment): string | null =>
  segment.session_id
    ? `${segment.base_preset_id ?? segment.preset_id}\u0000${segment.session_id}`
    : null

/** Windows for segments that share their native session; `segments` must be in `seq` order. */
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
    // A running maximum keeps the windows a partition even if the wall clock stepped back.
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
  /** Some entry predates the window: everything before it in the transcript does too. */
  older: boolean
  /**
   * Some entry belongs to another segment of the same session (a later one by time, or the first
   * one for a batch without timestamps), so the reader keeps going.
   */
  newer: boolean
}

/**
 * Keeps the entries of a transcript batch (in file order) that fall inside `window`. Untimed
 * entries, such as tool results, follow the closest timed entry before them in the batch, or the
 * first timed entry when they lead it. A batch without any timestamp cannot be placed by time: in
 * history it belongs to the session's first segment, and a live tail (`isLiveTail`) owns it because
 * it was appended after every earlier segment.
 */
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

/** One node's windows, recomputed lazily after each segment refresh. */
export class SessionWindows {
  private windows: Map<string, EntryWindow> | null = null
  /** Untimed records of a shared session, keyed by native session and source id, to their item. */
  private readonly untimed = new Map<string, string>()

  constructor(private readonly segments: () => readonly ChatSessionSegment[]) {}

  invalidate(): void {
    this.windows = null
  }

  private windowOf(segmentId: string): EntryWindow | undefined {
    this.windows ??= sharedSessionWindows(this.segments())
    return this.windows.get(segmentId)
  }

  /** Live appends of the active segment, minus entries an earlier segment of its session owns. */
  ownLive(segmentId: string, items: ParsedChatItem[]): ParsedChatItem[] {
    const window = items.length > 0 ? this.windowOf(segmentId) : undefined
    return window ? ownEntries(items, window, true).items : items
  }

  private untimedKey(segment: ChatSessionSegment, parsed: ParsedChatItem): string | null {
    if (timeOf(parsed) !== null || !this.windowOf(segment.id)) return null
    return `${sessionKey(segment)}\u0000${parsed.sourceId}`
  }

  /**
   * An untimed record that several segments of one native session read (a live tail, then a
   * history read of the earliest segment) renders once, as the item that materialized it first.
   * Distinct source ids and distinct native sessions never merge.
   */
  renderedUntimed(segment: ChatSessionSegment, parsed: ParsedChatItem): string | undefined {
    const key = this.untimedKey(segment, parsed)
    return key ? this.untimed.get(key) : undefined
  }

  noteRendered(segment: ChatSessionSegment, parsed: ParsedChatItem, itemId: string): void {
    const key = this.untimedKey(segment, parsed)
    if (key && !this.untimed.has(key)) this.untimed.set(key, itemId)
  }

  /**
   * Reads windows backwards until one holds entries this segment owns. Transcripts only grow at
   * the end, so an entry older than the segment ends its history; windows owned entirely by later
   * segments of the session are skipped, a bounded number per call.
   */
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
