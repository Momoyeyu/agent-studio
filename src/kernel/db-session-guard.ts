import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { syncBoundSessionSegment } from './db-session-segments.ts'
import { normalizePathKey } from './session-capture/fs.ts'

export interface ActiveSessionHolder {
  id: string
  name: string
}

export type ClaimSessionResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: 'claimed'; holder: ActiveSessionHolder }
  | { ok: false; reason: 'inactive' | 'conflict' }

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

// Protects the current session of same-task / same-cwd siblings (including stopped ones) from
// automatic capture. Explicit binds (setNodeSession, handoff, --resume) bypass this guard, and a
// node may always reclaim a session that already appears in its own segment history.
export const findOwnedSegmentSessionHolder = (
  db: StudioDb,
  sessionId: string,
  excludeNodeId: string
): ActiveSessionHolder | null => {
  if (!sessionId) return null
  const self = db
    .prepare('SELECT task_id, cwd, session_id FROM nodes WHERE id = ?')
    .get(excludeNodeId) as { task_id: string; cwd: string; session_id: string | null } | undefined
  if (!self || self.session_id === sessionId) return null
  const ownedBySelf = db
    .prepare('SELECT 1 FROM node_session_segments WHERE node_id = ? AND session_id = ? LIMIT 1')
    .get(excludeNodeId, sessionId)
  if (ownedBySelf) return null
  const cwdKey = normalizePathKey(self.cwd)
  const candidates = db
    .prepare(
      `SELECT id, name, task_id, cwd, session_id FROM nodes
       WHERE id != ? AND (session_id = ? OR id IN (
         SELECT node_id FROM node_session_segments WHERE session_id = ?
       ))`
    )
    .all(excludeNodeId, sessionId, sessionId) as Array<{
    id: string
    name: string
    task_id: string
    cwd: string
    session_id: string | null
  }>
  const latestSegmentStmt = db.prepare(
    'SELECT session_id FROM node_session_segments WHERE node_id = ? ORDER BY seq DESC LIMIT 1'
  )
  for (const row of candidates) {
    if (row.task_id !== self.task_id && normalizePathKey(row.cwd) !== cwdKey) continue
    if (row.session_id === sessionId) return { id: row.id, name: String(row.name ?? row.id) }
    const latest = latestSegmentStmt.get(row.id) as { session_id: string | null } | undefined
    if (latest?.session_id === sessionId) return { id: row.id, name: String(row.name ?? row.id) }
  }
  return null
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
  options: {
    requireActive?: boolean
    autoCapture?: boolean
    expectedSessionId?: string | null
  } = {}
): ClaimSessionResult => {
  if (!sessionId) return { ok: false, reason: 'inactive' }
  const findHolder = () =>
    findActiveSessionHolder(db, sessionId, nodeId) ??
    (options.autoCapture
      ? (findPendingRecoverySessionHolder(db, sessionId, nodeId) ??
        findOwnedSegmentSessionHolder(db, sessionId, nodeId))
      : null)
  try {
    return db.transaction(() => {
      const current = db.prepare('SELECT session_id, status FROM nodes WHERE id = ?').get(nodeId) as
        | { session_id: string | null; status: string }
        | undefined
      if (!current) return { ok: false, reason: 'inactive' }
      if (options.requireActive && current.status === 'stopped') {
        return { ok: false, reason: 'inactive' }
      }
      if (
        options.expectedSessionId !== undefined &&
        current.session_id !== options.expectedSessionId
      ) {
        return { ok: false, reason: 'conflict' }
      }
      const holder = findHolder()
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
    const holder = findHolder()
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
