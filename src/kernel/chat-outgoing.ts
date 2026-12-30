import type { ChatOutgoingMessageInfo, ChatTimelineItem } from '../shared/types.ts'
import { MAX_DELIVERY_BODY_BYTES, type OutgoingStudioHint, utf8Slice } from './chat-parser-utils.ts'
import type { StudioService } from './service.ts'

interface SentMessageRow {
  id: string
  to_node_id: string
  kind: 'send' | 'report'
  body: string
  delivery: 'pending' | 'delivered' | 'failed'
  created_at: number
}

const MAX_OUTGOING_LOOKUP_ATTEMPTS = 16
const NODE_ID = /^n-[a-f0-9]+$/i

// Transcript tool_use is written right before `studio send/report` hits the kernel,
// so match against the messages table on subsequent polls for exact body and delivery state.
export class OutgoingDeliveryTracker {
  private readonly claimedMessageIds = new Set<string>()
  private readonly unresolved = new Map<
    string,
    { item: ChatTimelineItem; targetId: string; attempts: number }
  >()
  private readonly pendingByMessageId = new Map<string, ChatTimelineItem>()

  constructor(
    private readonly nodeId: string,
    private readonly taskId: string,
    private readonly service: StudioService
  ) {}

  init(hint: OutgoingStudioHint, item: ChatTimelineItem): ChatOutgoingMessageInfo {
    const target = (hint.target ?? (hint.kind === 'report' ? 'parent' : ''))
      .trim()
      .replace(/^@+/, '')
    const targetId = this.resolveRecipient(target, item.created_at ?? Date.now())
    if (targetId) this.unresolved.set(item.id, { item, targetId, attempts: 0 })
    return {
      message_id: null,
      to: hint.target ?? (hint.kind === 'report' ? '上级' : ''),
      to_id: NODE_ID.test(target) ? target : null,
      kind: hint.kind,
      body: '',
      delivery: null,
    }
  }

  private resolveRecipient(target: string, createdAt: number): string | null {
    const db = this.service.db
    if (!target) return null
    if (target === 'parent') return db.getNode(this.nodeId)?.parent_id ?? null
    if (target === 'self') return this.nodeId
    if (target === 'children' || target === 'all' || target === '*') {
      const nodes =
        target === 'children'
          ? db.listChildren(this.nodeId)
          : db.listNodes(this.taskId).filter((node) => node.id !== this.nodeId)
      return nodes.length === 1 ? (nodes[0]?.id ?? null) : null
    }
    if (db.getNodeTaskId(target) === this.taskId) return target
    const matches = db
      .prepare(
        'SELECT id FROM nodes WHERE task_id = ? AND name = ? COLLATE NOCASE AND created_at <= ? LIMIT 2'
      )
      .all(this.taskId, target, createdAt) as { id: string }[]
    if (matches.length === 0 && NODE_ID.test(target)) return target
    return matches.length === 1 ? (matches[0]?.id ?? null) : null
  }

  refresh(): ChatTimelineItem[] {
    if (this.unresolved.size === 0 && this.pendingByMessageId.size === 0) return []
    const changed = new Map<string, ChatTimelineItem>()
    const timestamps = [...this.unresolved.values()].map((u) => u.item.created_at ?? Date.now())
    const since = timestamps.length > 0 ? Math.min(...timestamps) - 5000 : 0
    const rows =
      this.unresolved.size === 0
        ? []
        : (this.service.db
            .prepare(
              `SELECT id, to_node_id, kind, body, delivery, created_at FROM messages
           WHERE task_id = ? AND from_node_id = ? AND created_at >= ?
           ORDER BY created_at DESC LIMIT 50`
            )
            .all(this.taskId, this.nodeId, since) as unknown as SentMessageRow[])
    for (const [id, entry] of this.unresolved) {
      entry.attempts += 1
      const outgoing = entry.item.outgoing
      if (!outgoing) {
        this.unresolved.delete(id)
        continue
      }
      const earliest = (entry.item.created_at ?? 0) - 5000
      const candidates = rows.filter(
        (r) =>
          !this.claimedMessageIds.has(r.id) &&
          r.created_at >= earliest &&
          r.kind === outgoing.kind &&
          r.to_node_id === entry.targetId
      )
      const row = candidates.length === 1 ? candidates[0] : undefined
      if (row) {
        this.applyRow(entry.item, row)
        this.unresolved.delete(id)
        if (row.delivery === 'pending') this.pendingByMessageId.set(row.id, entry.item)
        changed.set(id, entry.item)
      } else if (entry.attempts >= MAX_OUTGOING_LOOKUP_ATTEMPTS) {
        this.unresolved.delete(id)
      }
    }

    if (this.pendingByMessageId.size === 0) return [...changed.values()]
    const lookup = this.service.db.prepare('SELECT delivery FROM messages WHERE id = ?')
    for (const [messageId, item] of this.pendingByMessageId) {
      const delivery = (
        lookup.get(messageId) as { delivery: SentMessageRow['delivery'] } | undefined
      )?.delivery
      if (!delivery || item.outgoing?.message_id !== messageId) {
        this.pendingByMessageId.delete(messageId)
        continue
      }
      if (item.outgoing.delivery !== delivery) {
        item.outgoing.delivery = delivery
        changed.set(item.id, item)
      }
      if (delivery !== 'pending') this.pendingByMessageId.delete(messageId)
    }

    return [...changed.values()]
  }

  private applyRow(item: ChatTimelineItem, row: SentMessageRow): void {
    this.claimedMessageIds.add(row.id)
    const target = this.service.db.getNode(row.to_node_id)
    item.outgoing = {
      message_id: row.id,
      to: target?.name ?? item.outgoing?.to ?? row.to_node_id,
      to_id: row.to_node_id,
      kind: row.kind === 'report' ? 'report' : 'send',
      body: utf8Slice(row.body.trim(), MAX_DELIVERY_BODY_BYTES),
      delivery: row.delivery,
    }
  }
}
