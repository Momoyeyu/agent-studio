import type { StudioDb } from './db.ts'
import type { Row } from './db-rows.ts'
import type { PtyManager } from './pty-manager.ts'
import { readRpcErrorFields } from './rpc-error.ts'

export interface PendingHandoff {
  node_id: string
  message_id: string
  prompt: string
  previous_session_id: string | null
  created_at: number
}

const inFlightByDb = new WeakMap<StudioDb, Set<string>>()

const toPendingHandoff = (row: Row): PendingHandoff => ({
  node_id: String(row.node_id),
  message_id: String(row.message_id),
  prompt: String(row.prompt),
  previous_session_id: row.previous_session_id ? String(row.previous_session_id) : null,
  created_at: Number(row.created_at),
})

export const savePendingHandoff = (db: StudioDb, handoff: PendingHandoff): void => {
  db.db
    .prepare(
      `INSERT INTO pending_handoffs (node_id, message_id, prompt, previous_session_id, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(node_id) DO UPDATE SET
         message_id = excluded.message_id,
         prompt = excluded.prompt,
         previous_session_id = excluded.previous_session_id,
         created_at = excluded.created_at`
    )
    .run(
      handoff.node_id,
      handoff.message_id,
      handoff.prompt,
      handoff.previous_session_id,
      handoff.created_at
    )
}

export const clearPendingHandoff = (db: StudioDb, nodeId: string, messageId?: string): void => {
  try {
    if (messageId !== undefined) {
      db.db
        .prepare('DELETE FROM pending_handoffs WHERE node_id = ? AND message_id = ?')
        .run(nodeId, messageId)
      return
    }
    db.db.prepare('DELETE FROM pending_handoffs WHERE node_id = ?').run(nodeId)
  } catch {
    // Database may already be closed during kernel teardown.
  }
}

export const getPendingHandoff = (db: StudioDb, nodeId: string): PendingHandoff | null => {
  const row = db.db.prepare('SELECT * FROM pending_handoffs WHERE node_id = ?').get(nodeId) as
    | Row
    | undefined
  return row ? toPendingHandoff(row) : null
}

const isMessageDelivered = (db: StudioDb, messageId: string): boolean => {
  const row = db.db.prepare('SELECT delivery FROM messages WHERE id = ?').get(messageId) as
    | { delivery?: string }
    | undefined
  return row?.delivery === 'delivered'
}

// Delivers an interrupted handoff prompt once the restored node is ready. Ordinary pending
// `kind='system'` rows (interaction notices) are never touched; only Handoff writes this table.
export const deliverRecoveredHandoff = async (options: {
  db: StudioDb
  pty: Pick<PtyManager, 'submitPrompt'>
  nodeId: string
  readyTimeoutMs?: number
}): Promise<'none' | 'delivered' | 'queued' | 'failed'> => {
  const { db, pty, nodeId } = options
  const row = getPendingHandoff(db, nodeId)
  if (!row) return 'none'
  if (isMessageDelivered(db, row.message_id)) {
    clearPendingHandoff(db, nodeId, row.message_id)
    return 'none'
  }
  let active = inFlightByDb.get(db)
  if (!active) {
    active = new Set()
    inFlightByDb.set(db, active)
  }
  if (active.has(nodeId)) return 'none'
  active.add(nodeId)

  let settled: 'delivered' | 'failed' | null = null
  const settle = (status: 'delivered' | 'failed', error?: unknown) => {
    if (settled) return
    settled = status
    if (readRpcErrorFields(error).code === 'pasted_before_blocker') {
      clearPendingHandoff(db, nodeId, row.message_id)
    }
    try {
      db.setMessageDelivery(row.message_id, status)
      if (status === 'delivered') clearPendingHandoff(db, nodeId, row.message_id)
    } catch {
      // Ignore teardown DB errors.
    }
  }

  try {
    const delivery = await pty.submitPrompt(nodeId, row.prompt, {
      readyTimeoutMs: options.readyTimeoutMs ?? 60000,
      strictReady: true,
      settleMs: 1000,
      verifySubmit: true,
      onDelivered: () => settle('delivered'),
      onFailed: (error) => settle('failed', error),
    })
    if (delivery === 'delivered') settle('delivered')
    return settled ?? delivery
  } catch (error) {
    settle('failed', error)
    return 'failed'
  } finally {
    active.delete(nodeId)
  }
}
