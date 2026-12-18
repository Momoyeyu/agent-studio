import type { DatabaseSync } from 'node:sqlite'
import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { closeStaleOpenSegments, syncBoundSessionSegment } from './db-session-segments.ts'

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

// Early local_service exits record spawn_fault right before onExit's final session flush; session
// claims never clear it. Only a successful explicit spawn (clearSpawnFaultAfterSpawn) or a fresh
// session reset clears it, so the UI keeps the recovery hint.
const CLEAR_RECOVERABLE_SESSION_ISSUE = `
  session_issue = CASE WHEN session_issue = 'spawn_fault' THEN session_issue ELSE NULL END,
  session_issue_detail = CASE WHEN session_issue = 'spawn_fault' THEN session_issue_detail ELSE NULL END`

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

interface SessionHolderRow {
  id: string
  name: string
  status: string
  session_id: string | null
}

// Global ownership: session_id is a UUID, so any surviving node holding it via nodes.session_id,
// a pending/starting recovery entry, or an open segment owns it regardless of task, cwd, or brand.
// The earliest segment (started_at ASC, rowid ASC) among surviving nodes is the persistent owner
// fingerprint; only an explicit setNodeSession transfer may move a session away from that owner.
export const findSessionOwnerConflict = (
  db: StudioDb,
  nodeId: string,
  sessionId: string,
  options: { reclaimStopped?: boolean } = {}
): ActiveSessionHolder | null => {
  const sid = sessionId.trim()
  if (!sid) return null
  const holders = db
    .prepare(
      `SELECT n.id, n.name, n.status, n.session_id FROM nodes n
       WHERE n.id != ? AND (
         n.session_id = ?
         OR EXISTS(
           SELECT 1 FROM node_session_segments s
           WHERE s.node_id = n.id AND s.session_id = ? AND s.ended_at IS NULL
         )
         OR EXISTS(
           SELECT 1 FROM recovery_entries r
           WHERE r.node_id = n.id AND r.session_id = ? AND r.state IN ('pending', 'starting')
         )
       )
       ORDER BY n.created_at ASC, n.id ASC`
    )
    .all(nodeId, sid, sid, sid) as unknown as SessionHolderRow[]
  if (holders.length === 0) return null
  const earliest = db
    .prepare(
      `SELECT n.id, n.name FROM node_session_segments s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.session_id = ?
       ORDER BY s.started_at ASC, s.rowid ASC LIMIT 1`
    )
    .get(sid) as { id: string; name: string } | undefined

  const active = holders.find((h) => h.status !== 'stopped')
  if (earliest?.id === nodeId) {
    return active ? { id: active.id, name: String(active.name ?? active.id) } : null
  }
  if (options.reclaimStopped && !active) {
    // A bound owner reclaiming its own session (or an explicit pinned claim where no peer holds
    // nodes.session_id) must not be blocked by a stopped peer's stale open segment.
    const boundHolder = holders.find((h) => h.session_id === sid)
    if (!boundHolder) return null
    const self = db.prepare('SELECT session_id FROM nodes WHERE id = ?').get(nodeId) as
      | { session_id: string | null }
      | undefined
    if (self?.session_id === sid) return null
  }
  const preferred =
    (earliest && holders.find((h) => h.id === earliest.id)) ??
    active ??
    holders.find((h) => h.session_id === sid) ??
    holders[0]
  return preferred ? { id: preferred.id, name: String(preferred.name ?? preferred.id) } : null
}

export const findOwnedSegmentSessionHolder = (
  db: StudioDb,
  sessionId: string,
  excludeNodeId: string
): ActiveSessionHolder | null => findSessionOwnerConflict(db, excludeNodeId, sessionId)

const releaseOtherSessionHolders = (db: StudioDb, nodeId: string, sessionId: string): void => {
  const now = Date.now()
  db.prepare(
    `UPDATE node_session_segments SET ended_at = MAX(started_at, ?)
     WHERE session_id = ? AND ended_at IS NULL AND node_id != ?`
  ).run(now, sessionId, nodeId)
  db.prepare(
    `UPDATE nodes SET session_id = NULL, ${CLEAR_SESSION_MODEL}, updated_at = ?
     WHERE id != ? AND session_id = ?`
  ).run(now, nodeId, sessionId)
  db.prepare(
    'UPDATE recovery_entries SET session_id = NULL, updated_at = ? WHERE node_id != ? AND session_id = ?'
  ).run(now, nodeId, sessionId)
}

export const migrateSessionIssue = (db: DatabaseSync): void => {
  const cols = db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
  if (!cols.some((col) => col.name === 'session_issue')) {
    db.exec('ALTER TABLE nodes ADD COLUMN session_issue TEXT')
  }
  if (!cols.some((col) => col.name === 'session_issue_detail')) {
    db.exec('ALTER TABLE nodes ADD COLUMN session_issue_detail TEXT')
  }
  if (!cols.some((col) => col.name === 'user_stopped')) {
    db.exec('ALTER TABLE nodes ADD COLUMN user_stopped INTEGER NOT NULL DEFAULT 0')
  }
  if (!cols.some((col) => col.name === 'keep_awake')) {
    db.exec('ALTER TABLE nodes ADD COLUMN keep_awake INTEGER NOT NULL DEFAULT 0')
  }
  db.prepare('UPDATE nodes SET user_stopped = 0 WHERE user_stopped != 0').run()
}

export const migrateUniqueNodeSession = (db: StudioDb): void => {
  try {
    db.transaction(() => {
      db.prepare("UPDATE nodes SET session_id = NULL WHERE session_id = ''").run()
      const active = db
        .prepare(
          `SELECT n.id AS id, n.session_id AS session_id,
             (SELECT MIN(s.started_at) FROM node_session_segments s WHERE s.session_id = n.session_id) AS first_segment_at
           FROM nodes n
           WHERE n.status != 'stopped' AND n.session_id IS NOT NULL
           ORDER BY (first_segment_at IS NULL) ASC, first_segment_at ASC, n.created_at ASC, n.id ASC`
        )
        .all() as Array<{ id: string; session_id: string }>
      const keepers = new Set<string>()
      const conflictStmt = db.prepare(
        "UPDATE nodes SET status = 'stopped', session_issue = 'owner_conflict', updated_at = ? WHERE id = ?"
      )
      const now = Date.now()
      for (const row of active) {
        if (!row.session_id) continue
        if (keepers.has(row.session_id)) conflictStmt.run(now, row.id)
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
    transfer?: boolean
  } = {}
): ClaimSessionResult => {
  if (!sessionId) return { ok: false, reason: 'inactive' }
  const findHolder = () =>
    options.transfer
      ? null
      : findSessionOwnerConflict(db, nodeId, sessionId, {
          reclaimStopped: options.autoCapture !== true,
        })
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
      if (options.transfer) releaseOtherSessionHolders(db, nodeId, sessionId)
      else closeStaleOpenSegments(db.db, sessionId, nodeId)
      const changed = current.session_id !== sessionId
      if (changed) {
        db.prepare(
          `UPDATE nodes SET session_id = ?, ${CLEAR_RECOVERABLE_SESSION_ISSUE}, ${CLEAR_SESSION_MODEL}, updated_at = ? WHERE id = ?`
        ).run(sessionId, Date.now(), nodeId)
      } else {
        db.prepare(
          `UPDATE nodes SET ${CLEAR_RECOVERABLE_SESSION_ISSUE}
           WHERE id = ? AND (
             (session_issue IS NOT NULL AND session_issue != 'spawn_fault')
             OR (session_issue IS NULL AND session_issue_detail IS NOT NULL)
           )`
        ).run(nodeId)
      }
      syncBoundSessionSegment(db.db, nodeId, sessionId, current.status)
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

// Never silently NULL a victim's session_id on wake: losing the pointer turns the rightful owner
// into an unbound node that steals a third session by mtime. Keep session_id, flag the conflict,
// and let the caller force status='stopped' until explicit resolution.
export const clearConflictingSessionOnActivation = (
  db: StudioDb,
  nodeId: string,
  nextStatus: string | undefined
): ActiveSessionHolder | null => {
  if (!nextStatus || nextStatus === 'stopped') return null
  const current = db.prepare('SELECT session_id, status FROM nodes WHERE id = ?').get(nodeId) as
    | { session_id: string | null; status: string }
    | undefined
  if (!current?.session_id || current.status !== 'stopped') return null
  const holder = findSessionOwnerConflict(db, nodeId, current.session_id)
  if (!holder) return null
  db.prepare(
    "UPDATE nodes SET session_issue = 'owner_conflict', status = 'stopped', updated_at = ? WHERE id = ?"
  ).run(Date.now(), nodeId)
  return holder
}
