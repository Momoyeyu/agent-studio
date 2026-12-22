// Portions derived from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Turn grouping and settled work-run folding adapted from native-chat-work-run.ts / native-chat-tool-fold.ts.

import type { ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { buildChatEntries, type ChatTimelineEntry } from './chat-node-messages.ts'
import { type ChatToolRunSummary, summarizeToolRun } from './chat-tool-meta.ts'

export type ChatTurnBlock =
  | { key: string; kind: 'entry'; entry: ChatTimelineEntry }
  | {
      key: string
      kind: 'work-fold'
      entries: ChatTimelineEntry[]
      summary: ChatToolRunSummary
    }

export interface ChatTurn {
  key: string
  kind: 'preamble' | 'turn'
  segmentId: string
  prompt: ChatTimelineItem | null
  blocks: ChatTurnBlock[]
  startedAt: number | null
  endedAt: number | null
  workedMs: number | null
  isLive: boolean
}

const MAX_TURN_DURATION_MS = 24 * 60 * 60_000
const QUEUE_CANCEL_PREFIX = '已取消排队消息：'
const QUEUE_EXCERPT_PREFIX_MIN = 32

const normalizeQueueText = (value: string): string => value.replace(/\s+/g, ' ').trim()

const queueCancelExcerpt = (item: ChatTimelineItem): string | null => {
  if (item.kind !== 'system' || item.error || item.divider || item.deliveries?.length) return null
  if (!item.id.startsWith('queue-op:') && !item.id.includes(':queue-op:')) return null
  const text = item.text.trim()
  if (!text.startsWith(QUEUE_CANCEL_PREFIX)) return null
  return normalizeQueueText(text.slice(QUEUE_CANCEL_PREFIX.length)) || null
}

const isQueuedBubbleCandidate = (item: ChatTimelineItem): boolean =>
  !item.tool &&
  !item.error &&
  !item.divider &&
  !item.outgoing &&
  (item.kind === 'user' || Boolean(item.deliveries?.length))

const matchesQueueExcerpt = (candidateText: string, excerpt: string): boolean => {
  const normalized = normalizeQueueText(candidateText)
  if (!normalized) return false
  if (normalized === excerpt) return true
  return excerpt.length >= QUEUE_EXCERPT_PREFIX_MIN && normalized.startsWith(excerpt)
}

/** Claude keeps a consumed `queue:<id>` bubble as the formal message; drop it when its cancellation row arrives. */
export const pruneCancelledQueueItems = (
  items: readonly ChatTimelineItem[]
): ChatTimelineItem[] => {
  if (!items.some((item) => queueCancelExcerpt(item) !== null)) {
    return items as ChatTimelineItem[]
  }
  const removed = new Set<string>()
  for (let i = 0; i < items.length; i += 1) {
    const op = items[i]
    if (!op) continue
    const excerpt = queueCancelExcerpt(op)
    if (!excerpt) continue
    for (let j = i - 1; j >= 0; j -= 1) {
      const candidate = items[j]
      if (!candidate || removed.has(candidate.id)) continue
      if (candidate.segment_id !== op.segment_id) continue
      if (!isQueuedBubbleCandidate(candidate)) continue
      if (matchesQueueExcerpt(candidate.text, excerpt)) {
        removed.add(candidate.id)
        break
      }
    }
  }
  if (removed.size === 0) return items as ChatTimelineItem[]
  return items.filter((item) => !removed.has(item.id))
}

export const formatWorkedDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

export const computeWorkedMs = (
  startedAt: number | null,
  endedAt: number | null
): number | null => {
  if (startedAt === null || endedAt === null) return null
  const delta = endedAt - startedAt
  if (delta < 0 || delta > MAX_TURN_DURATION_MS) return null
  return delta
}

const entryItems = (entry: ChatTimelineEntry): ChatTimelineItem[] =>
  entry.kind === 'item' ? [entry.item] : entry.items

const isTurnPrompt = (
  entry: ChatTimelineEntry
): entry is { key: string; kind: 'item'; item: ChatTimelineItem } => {
  if (entry.kind !== 'item') return false
  const { item } = entry
  if (item.error || item.divider) return false
  return item.kind === 'user' || Boolean(item.deliveries?.length)
}

const isFoldableWorkEntry = (entry: ChatTimelineEntry): boolean => {
  if (entry.kind === 'process') return true
  const { item } = entry
  return item.kind === 'assistant' && item.turn_role === 'process' && !item.error
}

const hasProcessEntry = (entries: readonly ChatTimelineEntry[]): boolean =>
  entries.some((entry) => entry.kind === 'process')

/** Fold contiguous settled work spans of >= 2 entries (with at least one process run) into one row. */
const foldSettledWork = (entries: readonly ChatTimelineEntry[]): ChatTurnBlock[] => {
  const blocks: ChatTurnBlock[] = []
  let span: ChatTimelineEntry[] = []
  const flush = () => {
    if (span.length >= 2 && hasProcessEntry(span)) {
      const first = span[0]
      const last = span.at(-1)
      const items = span.flatMap(entryItems)
      if (first) {
        blocks.push({
          key: `work:${first.key}`,
          kind: 'work-fold',
          entries: span,
          summary: summarizeToolRun(items, {
            hasTrailingError: last?.kind === 'process' && last.hasTrailingError,
          }),
        })
      }
    } else {
      for (const entry of span) blocks.push({ key: entry.key, kind: 'entry', entry })
    }
    span = []
  }
  // A tail can start after the turn marker, or end before a separate completion
  // event. Keep the trailing reply readable even when it still says "process".
  let replyStart = entries.length
  while (replyStart > 0) {
    const entry = entries[replyStart - 1]
    if (entry?.kind !== 'item' || entry.item.kind !== 'assistant') break
    replyStart -= 1
  }
  for (const [index, entry] of entries.entries()) {
    if (index < replyStart && isFoldableWorkEntry(entry)) {
      span.push(entry)
      continue
    }
    flush()
    blocks.push({ key: entry.key, kind: 'entry', entry })
  }
  flush()
  return blocks
}

const lastTimestamp = (entries: readonly ChatTimelineEntry[]): number | null => {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (!entry) continue
    const items = entryItems(entry)
    for (let j = items.length - 1; j >= 0; j -= 1) {
      const ts = items[j]?.created_at
      if (typeof ts === 'number') return ts
    }
  }
  return null
}

interface RawTurn {
  kind: 'preamble' | 'turn'
  segmentId: string
  prompt: ChatTimelineItem | null
  body: ChatTimelineEntry[]
}

const splitRawTurns = (entries: readonly ChatTimelineEntry[]): RawTurn[] => {
  const turns: RawTurn[] = []
  let current: RawTurn | null = null
  for (const entry of entries) {
    const first = entryItems(entry)[0]
    const segmentId = first?.segment_id ?? ''
    if (isTurnPrompt(entry)) {
      if (current) turns.push(current)
      current = { kind: 'turn', segmentId, prompt: entry.item, body: [] }
      continue
    }
    if (!current || current.segmentId !== segmentId) {
      if (current) turns.push(current)
      current = { kind: 'preamble', segmentId, prompt: null, body: [] }
    }
    current.body.push(entry)
  }
  if (current) turns.push(current)
  return turns
}

export interface BuildChatTurnsOptions {
  turnActive?: boolean
}

export const buildChatTurns = (
  items: ChatTimelineItem[],
  options: BuildChatTurnsOptions = {}
): ChatTurn[] => {
  const turnActive = options.turnActive === true
  const entries = buildChatEntries(pruneCancelledQueueItems(items), { turnActive })
  const raw = splitRawTurns(entries)
  return raw.map((turn, index) => {
    const isLive = turnActive && index === raw.length - 1
    const startedAt = turn.prompt?.created_at ?? lastTimestamp(turn.body.slice(0, 1))
    const endedAt = isLive ? null : (lastTimestamp(turn.body) ?? turn.prompt?.created_at ?? null)
    const key = turn.prompt
      ? `turn:${turn.prompt.id}`
      : `preamble:${turn.body[0]?.key ?? `${turn.segmentId}:${index}`}`
    return {
      key,
      kind: turn.kind,
      segmentId: turn.segmentId,
      prompt: turn.prompt,
      blocks: isLive
        ? turn.body.map((entry) => ({ key: entry.key, kind: 'entry' as const, entry }))
        : foldSettledWork(turn.body),
      startedAt,
      endedAt,
      workedMs: turn.kind === 'turn' && !isLive ? computeWorkedMs(startedAt, endedAt) : null,
      isLive,
    }
  })
}

export const flattenTurnEntries = (turns: readonly ChatTurn[]): ChatTimelineEntry[] => {
  const entries: ChatTimelineEntry[] = []
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.kind === 'entry') entries.push(block.entry)
      else entries.push(...block.entries)
    }
  }
  return entries
}
