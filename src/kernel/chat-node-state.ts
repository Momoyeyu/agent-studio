import type {
  AgentNode,
  ChatHistoryPage,
  ChatSessionSegment,
  ChatTimelineItem,
} from '../shared/types.ts'
import {
  createSegmentCursor,
  historyEnd,
  readSegmentCursorWindow,
  type SegmentCursor,
} from './chat-history-cursor.ts'
import { BranchInvalidationTracker } from './chat-invalidation.ts'
import { OutgoingDeliveryTracker } from './chat-outgoing.ts'
import { type ParsedChatItem, parserForSegment } from './chat-parsers.ts'
import { segmentStartText } from './chat-segment-text.ts'
import { SessionWindows } from './chat-session-windows.ts'
import {
  locateCodexHistoryTranscripts,
  locateSegmentTranscript,
  type SafeTranscriptFile,
} from './chat-source.ts'
import { TranscriptTailer } from './chat-tailer.ts'
import { listSessionSegments } from './db-session-segments.ts'
import type { StudioService } from './service.ts'

const SEQ_BASE = 1_000_000_000
const DEFAULT_PAGE_SIZE = 50

const isCompactDivider = (item: { divider?: { kind: string } } | undefined): boolean =>
  item?.divider?.kind === 'compact'

export class ChatNodeState {
  readonly itemById = new Map<string, ChatTimelineItem>()
  private readonly toolByUseId = new Map<string, ChatTimelineItem>()
  private readonly cursors = new Map<string, SegmentCursor[]>()
  private readonly outgoingTracker: OutgoingDeliveryTracker
  private readonly branches = new BranchInvalidationTracker()
  readonly pendingIds = new Set<string>()
  // One ordered reference per existing itemById entry. The disk cursor has
  // advanced past these records, so evicting only the order loses history.
  items: ChatTimelineItem[] = []
  pending: ChatTimelineItem[] = []
  segments: ChatSessionSegment[]
  activeSegmentId: string | null = null
  tailer: TranscriptTailer | null = null
  segmentsDirty = false
  /** A known segment was deleted: items and cursors read for it are stale, so rebuild the view. */
  lostSegment = false
  private lastGroupId: string | null = null
  private lastGroupSegmentId: string | null = null
  private nextSeq = SEQ_BASE + 1
  private prevSeq = SEQ_BASE + 1
  /** Which transcript entries each segment owns when segments share a native session. */
  readonly windows = new SessionWindows(() => this.segments)

  constructor(
    readonly nodeId: string,
    readonly taskId: string,
    private readonly service: StudioService
  ) {
    this.segments = listSessionSegments(service.db.db, nodeId)
    this.outgoingTracker = new OutgoingDeliveryTracker(nodeId, taskId, service)
  }

  /** Re-reads the segments and flags a deleted one (a reverted return) for a rebuild. */
  refreshSegments(): ChatSessionSegment | undefined {
    const previous = this.segments
    this.segments = listSessionSegments(this.service.db.db, this.nodeId)
    this.windows.invalidate()
    if (!this.lostSegment) {
      const ids = new Set(this.segments.map((segment) => segment.id))
      this.lostSegment = previous.some((segment) => !ids.has(segment.id))
    }
    return this.segments[this.segments.length - 1]
  }

  get activeSegment(): ChatSessionSegment | undefined {
    return this.segments.find((s) => s.id === this.activeSegmentId)
  }

  get activeTranscriptPath(): string | undefined {
    return this.activeSegmentId
      ? this.cursors.get(this.activeSegmentId)?.[0]?.file.realPath
      : undefined
  }

  switchSegment(segment: ChatSessionSegment): void {
    if (this.activeSegmentId === segment.id) return
    const hadPrevious = this.activeSegmentId !== null
    this.activeSegmentId = segment.id
    this.lastGroupId = null
    if (!hadPrevious) return
    this.appendParsed(segment, [
      {
        sourceId: `seg-start-${segment.seq}`,
        kind: 'system',
        created_at: segment.started_at,
        text: segmentStartText(segment),
      },
    ])
  }

  attachTailer(segment: ChatSessionSegment, file: SafeTranscriptFile): boolean {
    const cursors = this.cursors.get(segment.id) ?? []
    let cursor = cursors[0]
    const changedFile = cursor?.file.realPath !== file.realPath
    if (!cursor || changedFile) {
      cursor = createSegmentCursor(segment, file)
      // Keep unread history in previous rollouts of the same thread.
      this.cursors.set(segment.id, [
        cursor,
        ...cursors.filter((previous) => previous.file.realPath !== file.realPath),
      ])
      this.primeCursor(segment, cursor)
    }
    const parser = cursor.liveParser ?? parserForSegment(segment.preset_id, segment.base_preset_id)
    this.tailer = new TranscriptTailer(
      file,
      parser,
      cursor.readUpToOffset,
      cursor.readDoc,
      cursor.docItems
    )
    return changedFile
  }

  private enqueuePending(item: ChatTimelineItem): void {
    if (this.pendingIds.has(item.id)) return
    this.pendingIds.add(item.id)
    this.pending.push(item)
  }

  private mergeAdjacentCompact(
    segment: ChatSessionSegment,
    parsed: ParsedChatItem,
    neighbor: ChatTimelineItem | undefined
  ): ChatTimelineItem | null {
    if (!isCompactDivider(parsed) || !isCompactDivider(neighbor)) return null
    if (!neighbor || neighbor.segment_id !== segment.id) return null
    if (parsed.text && neighbor.text) return null
    if (parsed.text && !neighbor.text) {
      neighbor.text = parsed.text
      neighbor.created_at ??= parsed.created_at
    }
    return neighbor
  }

  appendParsed(segment: ChatSessionSegment, parsed: readonly ParsedChatItem[]): void {
    for (const p of parsed) {
      const invalidated = this.branches.applyLive(
        segment,
        p,
        this.items,
        this.toolByUseId,
        (item) => this.enqueuePending(item)
      )
      if (invalidated || this.branches.isInvalidated(segment.id, p)) continue
      const merged = this.mergeAdjacentCompact(segment, p, this.items[this.items.length - 1])
      if (merged) {
        this.enqueuePending(merged)
        continue
      }
      const { item, created } = this.materialize(segment, p, this.nextSeq)
      if (created) {
        this.nextSeq += 1
        this.items.push(item)
        this.branches.noteMaterialized(segment.id, item, p)
      }
      this.enqueuePending(item)
    }
  }

  tailPage(): ChatHistoryPage {
    const slice = this.items.slice(-DEFAULT_PAGE_SIZE)
    return {
      node_id: this.nodeId,
      items: slice,
      has_more: this.items.length > DEFAULT_PAGE_SIZE || this.hasMoreOnDisk(),
      oldest_seq: slice[0]?.seq ?? null,
    }
  }

  historyPage(beforeSeq: number | undefined, limit: number): ChatHistoryPage {
    const anchor = beforeSeq ?? Number.MAX_SAFE_INTEGER
    const end = historyEnd(this.items, anchor)
    if (end > 0) {
      const older = this.items.slice(Math.max(0, end - limit), end)
      return {
        node_id: this.nodeId,
        items: older,
        has_more: end > limit || this.hasMoreOnDisk(),
        oldest_seq: older[0]?.seq ?? null,
      }
    }
    const loaded = this.loadOlder(limit).slice(-limit)
    const oldestSeq = loaded[0]?.seq ?? null
    const hasOlderInMemory = oldestSeq !== null && this.items.some((item) => item.seq < oldestSeq)
    return {
      node_id: this.nodeId,
      items: loaded,
      has_more: hasOlderInMemory || this.hasMoreOnDisk(),
      oldest_seq: oldestSeq,
    }
  }

  private primeCursor(segment: ChatSessionSegment, cursor: SegmentCursor): void {
    const batches: ParsedChatItem[][] = []
    let count = 0
    while (count < DEFAULT_PAGE_SIZE && !cursor.reachedStart && batches.length < 3) {
      const items = this.readCursorWindow(cursor)
      batches.unshift(items)
      count += items.length
    }
    for (const batch of batches) this.appendParsed(segment, batch)
  }

  loadOlder(limit: number): ChatTimelineItem[] {
    const node = this.service.db.getNode(this.nodeId)
    if (!node) return []
    const initial = this.items.length === 0
    const batches: Array<{ segment: ChatSessionSegment; items: ParsedChatItem[] }> = []
    let total = 0
    history: for (const segment of [...this.segments].reverse()) {
      if (total >= limit) break
      for (const cursor of this.getCursors(node, segment)) {
        let windows = 0
        while (total < limit && !cursor.reachedStart && windows < 3) {
          windows += 1
          const items = this.readCursorWindow(cursor)
          if (items.length === 0) continue
          batches.push({ segment, items })
          total += items.filter(
            (item) => !this.itemById.has(`${segment.id}:${item.sourceId}`)
          ).length
        }
        // Never interleave older segments ahead of unread bytes in this file.
        if (!cursor.reachedStart) break history
      }
    }
    batches.reverse()
    const createdItems: ChatTimelineItem[] = []
    let seq = initial ? SEQ_BASE + 1 : this.prevSeq - total
    for (const { segment, items } of batches) {
      for (const parsed of items) {
        const { item, created } = this.materialize(segment, parsed, seq)
        if (!created) continue
        seq += 1
        createdItems.push(item)
      }
    }
    if (createdItems.length === 0) return []
    const visible = createdItems.filter((item, index) => {
      if (!isCompactDivider(item) || item.text) return true
      const next = createdItems[index + 1] ?? this.items[0]
      return !(next?.segment_id === item.segment_id && isCompactDivider(next))
    })
    visible.sort((a, b) => a.seq - b.seq)
    this.items = [...visible, ...this.items]
    this.prevSeq = visible[0]?.seq ?? this.prevSeq
    if (initial) this.nextSeq = seq
    return initial ? this.items : visible
  }

  private getCursors(node: AgentNode, segment: ChatSessionSegment): SegmentCursor[] {
    const cached = this.cursors.get(segment.id)
    if (cached) return cached
    const brand = segment.base_preset_id ?? segment.preset_id
    let files: SafeTranscriptFile[]
    if (brand === 'codex') {
      const hint =
        segment.id === this.segments.at(-1)?.id
          ? (this.service.pty.liveNodes.get(node.id)?.sessionCapture?.boundFile ?? null)
          : null
      files = locateCodexHistoryTranscripts(this.service.db, node, segment, hint)
    } else {
      const file = locateSegmentTranscript(this.service.db, node, segment)
      files = file ? [file] : []
    }
    if (files.length === 0) return []
    const cursors = files.map((file) => createSegmentCursor(segment, file))
    this.cursors.set(segment.id, cursors)
    return cursors
  }

  private readCursorWindow(cursor: SegmentCursor): ParsedChatItem[] {
    return this.windows.readOwned(cursor, () => {
      const items = readSegmentCursorWindow(cursor, DEFAULT_PAGE_SIZE)
      return cursor.readDoc ? items : this.branches.pruneWindow(cursor.segmentId, items)
    })
  }

  private hasMoreOnDisk(): boolean {
    const node = this.service.db.getNode(this.nodeId)
    if (!node) return false
    for (const segment of [...this.segments].reverse()) {
      if (this.getCursors(node, segment).some((cursor) => !cursor.reachedStart)) return true
    }
    return false
  }

  refreshOutgoingDeliveries(): boolean {
    const changed = this.outgoingTracker.refresh()
    for (const item of changed) {
      if (!this.pendingIds.has(item.id)) {
        this.pendingIds.add(item.id)
        this.pending.push(item)
      }
    }
    return changed.length > 0
  }

  private materialize(
    segment: ChatSessionSegment,
    parsed: ParsedChatItem,
    seq: number
  ): { item: ChatTimelineItem; created: boolean } {
    const id = `${segment.id}:${parsed.sourceId}`
    const shared = this.windows.renderedUntimed(segment, parsed)
    const existing = this.itemById.get(id) ?? (shared ? this.itemById.get(shared) : undefined)
    if (parsed.isToolResult && parsed.tool) {
      const target =
        existing ?? (parsed.toolUseId ? this.toolByUseId.get(parsed.toolUseId) : undefined)
      if (target?.tool) {
        target.tool = {
          ...target.tool,
          status: parsed.tool.status,
          output_tail: parsed.tool.output_tail,
        }
        if (parsed.truncated) {
          target.truncated = true
          target.original_bytes = parsed.original_bytes
        }
        return { item: target, created: false }
      }
    }
    if (existing) {
      if (parsed.tool && existing.tool && !existing.tool.name) {
        existing.tool = {
          ...parsed.tool,
          status: existing.tool.status,
          output_tail: existing.tool.output_tail,
        }
      }
      if (!parsed.isToolResult && parsed.text && parsed.text !== existing.text) {
        existing.text = parsed.text
        existing.truncated = parsed.truncated
        existing.original_bytes = parsed.original_bytes
      }
      if (parsed.turnRole && existing.turn_role !== parsed.turnRole) {
        existing.turn_role = parsed.turnRole
      }
      if (parsed.divider && !existing.divider) {
        existing.divider = parsed.divider
      }
      if (parsed.error && !existing.error) {
        existing.error = parsed.error
      }
      return { item: existing, created: false }
    }
    if (this.lastGroupSegmentId !== segment.id) {
      this.lastGroupId = null
      this.lastGroupSegmentId = segment.id
    }
    let groupId: string | undefined
    if (parsed.stepGroup) {
      groupId = this.lastGroupId ?? `${segment.id}:g${seq}`
      this.lastGroupId = groupId
    } else {
      this.lastGroupId = null
    }
    const item: ChatTimelineItem = {
      id,
      segment_id: segment.id,
      seq,
      kind: parsed.kind,
      created_at: parsed.created_at,
      text: parsed.text,
      ...(parsed.tool ? { tool: { ...parsed.tool } } : {}),
      ...(parsed.deliveries ? { deliveries: parsed.deliveries } : {}),
      ...(parsed.divider ? { divider: parsed.divider } : {}),
      ...(parsed.error ? { error: parsed.error } : {}),
      ...(groupId ? { group_id: groupId } : {}),
      ...(parsed.turnRole ? { turn_role: parsed.turnRole } : {}),
      ...(parsed.truncated ? { truncated: true } : {}),
      ...(parsed.original_bytes !== undefined ? { original_bytes: parsed.original_bytes } : {}),
    }
    if (parsed.outgoingHint) item.outgoing = this.outgoingTracker.init(parsed.outgoingHint, item)
    this.itemById.set(id, item)
    this.windows.noteRendered(segment, parsed, id)
    if (parsed.toolUseId) this.toolByUseId.set(parsed.toolUseId, item)
    return { item, created: true }
  }
}
