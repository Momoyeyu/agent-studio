import type { MessageDelivery, UnconfirmedUserMessage } from '../shared/types.ts'
import type { StudioDb } from './db.ts'

export const UNCONFIRMED_USER_MESSAGE_WINDOW_MS = 24 * 60 * 60 * 1000

export interface UserMessageRow {
  id: string
  task_id: string
  to_node_id: string
  body: string
  delivery: MessageDelivery
  delivery_reason: string | null
  created_at: number
  attempted_at: number
}

const COLUMNS = `id, task_id, to_node_id, body, delivery, delivery_reason, created_at,
                  COALESCE(resent_at, created_at) AS attempted_at`

export const getUserMessage = (db: StudioDb, messageId: string): UserMessageRow | undefined =>
  db
    .prepare(
      `SELECT ${COLUMNS} FROM messages
       WHERE id = ? AND kind = 'user' AND from_node_id IS NULL AND dismissed_at IS NULL`
    )
    .get(messageId) as UserMessageRow | undefined

export const listUnconfirmedUserMessages = (
  db: StudioDb,
  filter: { nodeId?: string; taskId?: string },
  now = Date.now()
): UnconfirmedUserMessage[] => {
  if (!filter.nodeId && !filter.taskId) return []
  const scope = filter.nodeId ? 'to_node_id = ?' : 'task_id = ?'
  const scopeId = filter.nodeId ?? filter.taskId ?? ''
  const rows = db
    .prepare(
      `SELECT ${COLUMNS} FROM messages
       WHERE ${scope} AND kind = 'user' AND from_node_id IS NULL
         AND delivery = 'failed' AND dismissed_at IS NULL AND COALESCE(resent_at, created_at) >= ?
       ORDER BY created_at ASC, id ASC`
    )
    .all(scopeId, now - UNCONFIRMED_USER_MESSAGE_WINDOW_MS) as unknown as UserMessageRow[]
  return rows.map((row) => ({
    message_id: row.id,
    task_id: row.task_id,
    node_id: row.to_node_id,
    body: row.body,
    reason: row.delivery_reason ?? null,
    created_at: row.created_at,
  }))
}

export const listUserMessagesToReconcile = (
  db: StudioDb,
  since: number,
  limit: number
): UserMessageRow[] =>
  db
    .prepare(
      `SELECT * FROM (
         SELECT ${COLUMNS} FROM messages
         WHERE kind = 'user' AND from_node_id IS NULL AND dismissed_at IS NULL
           AND delivery IN ('pending', 'unconfirmed', 'delivered')
           AND COALESCE(resent_at, created_at) >= ?
           AND EXISTS (SELECT 1 FROM nodes WHERE nodes.id = messages.to_node_id AND nodes.task_id = messages.task_id)
         ORDER BY delivery = 'delivered', attempted_at DESC, rowid DESC
         LIMIT ?
       ) ORDER BY attempted_at ASC, id ASC`
    )
    .all(since, limit) as unknown as UserMessageRow[]

export const listUserMessagesToReconcileForNode = (
  db: StudioDb,
  nodeId: string,
  since: number,
  limit: number
): UserMessageRow[] =>
  db
    .prepare(
      `SELECT * FROM (
         SELECT ${COLUMNS} FROM messages
         WHERE to_node_id = ? AND kind = 'user' AND from_node_id IS NULL AND dismissed_at IS NULL
           AND delivery IN ('pending', 'unconfirmed', 'delivered')
           AND COALESCE(resent_at, created_at) >= ?
           AND EXISTS (SELECT 1 FROM nodes WHERE nodes.id = messages.to_node_id AND nodes.task_id = messages.task_id)
         ORDER BY delivery = 'delivered', attempted_at DESC, rowid DESC
         LIMIT ?
       ) ORDER BY attempted_at ASC, id ASC`
    )
    .all(nodeId, since, limit) as unknown as UserMessageRow[]

export const hasUnconfirmedUserMessages = (db: StudioDb, nodeId: string, since: number): boolean =>
  Boolean(
    db
      .prepare(
        `SELECT 1 FROM messages
         WHERE to_node_id = ? AND kind = 'user' AND from_node_id IS NULL AND dismissed_at IS NULL
           AND delivery = 'unconfirmed' AND COALESCE(resent_at, created_at) >= ?
         LIMIT 1`
      )
      .get(nodeId, since)
  )

export const dismissUserMessage = (
  db: StudioDb,
  messageId: string,
  now = Date.now()
): { task_id: string; node_id: string } | null => {
  const row = getUserMessage(db, messageId)
  if (!row || row.delivery !== 'failed') return null
  db.prepare('UPDATE messages SET dismissed_at = ? WHERE id = ? AND dismissed_at IS NULL').run(
    now,
    messageId
  )
  return { task_id: row.task_id, node_id: row.to_node_id }
}

export const resetUserMessageForResend = (db: StudioDb, messageId: string): void => {
  db.prepare(
    `UPDATE messages
     SET delivery = 'pending', delivered_at = NULL, delivery_reason = NULL, resent_at = ?
     WHERE id = ?`
  ).run(Date.now(), messageId)
}
