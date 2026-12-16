import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { syncBoundSessionSegment } from './db-session-segments.ts'

export interface ActiveSessionHolder {
  id: string
  name: string
}

export type ClaimSessionResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: 'claimed'; holder: ActiveSessionHolder }
  | { ok: false; reason: 'inactive' }

const CLEAR_SESSION_MODEL = `
  detected_model = CASE WHEN detected_model_source = 'session' THEN NULL ELSE detected_model END,
  detected_model_source = CASE WHEN detected_model_source = 'session' THEN NULL ELSE detected_model_source END`

export const findActiveSessionHolder = (
  db: StudioDb,
  sessionId: string,
  excludeNodeId?: string
): ActiveSessionHolder | null => {
  if (!sessionId) return null
  const row = (
    excludeNodeId
      ? db
          .prepare(
            "SELECT id, name FROM nodes WHERE session_id = ? AND status != 'stopped' AND id != ? LIMIT 1"
          )
          .get(sessionId, excludeNodeId)
      : db
          .prepare(
            "SELECT id, name FROM nodes WHERE session_id = ? AND status != 'stopped' LIMIT 1"
          )
          .get(sessionId)
  ) as { id?: string; name?: string } | undefined
  return row?.id ? { id: row.id, name: String(row.name ?? row.id) } : null
}

export const findPendingRecoverySessionHolder = (
  db: StudioDb,
  sessionId: string,
  excludeNodeId?: string
): ActiveSessionHolder | null => {
  if (!sessionId) return null
  const row = (
    excludeNodeId
      ? db
          .prepare(
            `SELECT n.id, n.name FROM recovery_entries r
             JOIN nodes n ON n.id = r.node_id
             WHERE r.state IN ('pending', 'starting') AND n.id != ?
               AND (n.session_id = ? OR (n.session_id IS NULL AND r.session_id = ?))
             LIMIT 1`
          )
          .get(excludeNodeId, sessionId, sessionId)
      : db
          .prepare(
            `SELECT n.id, n.name FROM recovery_entries r
             JOIN nodes n ON n.id = r.node_id
             WHERE r.state IN ('pending', 'starting')
               AND (n.session_id = ? OR (n.session_id IS NULL AND r.session_id = ?))
             LIMIT 1`
          )
          .get(sessionId, sessionId)
  ) as { id?: string; name?: string } | undefined
  return row?.id ? { id: row.id, name: String(row.name ?? row.id) } : null
}

export const migrateUniqueNodeSession = (db: StudioDb): void => {
  try {
    db.transaction(() => {
      db.prepare("UPDATE nodes SET session_id = NULL WHERE session_id = ''").run()
      const active = db
        .prepare(
          `SELECT id, session_id FROM nodes
           WHERE status != 'stopped' AND session_id IS NOT NULL
           ORDER BY updated_at DESC, last_active_at DESC, created_at ASC, id ASC`
        )
        .all() as Array<{ id: string; session_id: string }>
      const keepers = new Set<string>()
      const clearStmt = db.prepare(
        `UPDATE nodes SET session_id = NULL, ${CLEAR_SESSION_MODEL}, updated_at = ? WHERE id = ?`
      )
      const now = Date.now()
      for (const row of active) {
        if (!row.session_id) continue
        if (keepers.has(row.session_id)) clearStmt.run(now, row.id)
        else keepers.add(row.session_id)
      }
    })
  } catch {
    // Never block startup on a metadata repair; CREATE UNIQUE INDEX is best-effort below.
  }
  try {
    db.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_active_session_unique ON nodes(session_id) WHERE session_id IS NOT NULL AND status != 'stopped'"
    )
  } catch {
    // If dedup could not complete, the conditional claim path still enforces single ownership.
  }
}

export const claimNodeSession = (
  db: StudioDb,
  nodeId: string,
  sessionId: string,
  options: { requireActive?: boolean } = {}
): ClaimSessionResult => {
  if (!sessionId) return { ok: false, reason: 'inactive' }
  try {
    return db.transaction(() => {
      const current = db.prepare('SELECT session_id, status FROM nodes WHERE id = ?').get(nodeId) as
        | { session_id: string | null; status: string }
        | undefined
      if (!current) return { ok: false, reason: 'inactive' }
      if (options.requireActive && current.status === 'stopped') {
        return { ok: false, reason: 'inactive' }
      }
      const holder = findActiveSessionHolder(db, sessionId, nodeId)
      if (holder) return { ok: false, reason: 'claimed', holder }
      const changed = current.session_id !== sessionId
      if (changed) {
        db.prepare(
          `UPDATE nodes SET session_id = ?, ${CLEAR_SESSION_MODEL}, updated_at = ? WHERE id = ?`
        ).run(sessionId, Date.now(), nodeId)
        syncBoundSessionSegment(db.db, nodeId, sessionId, current.status)
      }
      return { ok: true, changed }
    })
  } catch {
    const holder = findActiveSessionHolder(db, sessionId, nodeId)
    if (holder) return { ok: false, reason: 'claimed', holder }
    throw new Error('Failed to bind session')
  }
}

export const sanitizeInsertNodeSession = (
  db: StudioDb,
  node: Pick<AgentNode, 'status' | 'session_id' | 'detected_model' | 'detected_model_source'>
): Pick<AgentNode, 'session_id' | 'detected_model' | 'detected_model_source'> => {
  const conflict =
    node.status !== 'stopped' &&
    node.session_id !== null &&
    findActiveSessionHolder(db, node.session_id) !== null
  if (!conflict) return node
  const isSessionModel = node.detected_model_source === 'session'
  return {
    session_id: null,
    detected_model: isSessionModel ? null : node.detected_model,
    detected_model_source: isSessionModel ? null : node.detected_model_source,
  }
}

export const clearConflictingSessionOnActivation = (
  db: StudioDb,
  nodeId: string,
  nextStatus: string | undefined
): void => {
  if (!nextStatus || nextStatus === 'stopped') return
  const current = db.prepare('SELECT session_id, status FROM nodes WHERE id = ?').get(nodeId) as
    | { session_id: string | null; status: string }
    | undefined
  if (!current?.session_id || current.status !== 'stopped') return
  if (!findActiveSessionHolder(db, current.session_id, nodeId)) return
  db.prepare(
    `UPDATE nodes SET session_id = NULL, ${CLEAR_SESSION_MODEL}, updated_at = ? WHERE id = ?`
  ).run(Date.now(), nodeId)
}
