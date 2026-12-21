import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { closeStaleOpenSegments, syncBoundSessionSegment } from './db-session-segments.ts'
import {
  type ActiveSessionHolder,
  closeForeignOpenSegments,
  describeSessionOwnerConflict,
} from './session-conflict.ts'

export type { ActiveSessionHolder } from './session-conflict.ts'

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

// Global ownership: session_id is a UUID, so any surviving node holding it via nodes.session_id,
// a pending/starting recovery entry, or an open segment that still legitimately belongs to it
// owns it regardless of task, cwd, or brand. Zombie open segments (holder no longer bound and no
// pending/starting recovery, with exactly one other bound owner) are closed by the shared helper
// before selection. The earliest segment among legal owners is the persistent owner fingerprint.
export const findSessionOwnerConflict = (
  db: StudioDb,
  nodeId: string,
  sessionId: string,
  options: { reclaimStopped?: boolean; strict?: boolean } = {}
): ActiveSessionHolder | null => {
  const resolution = describeSessionOwnerConflict(db.db, nodeId, sessionId, options)
  return resolution ? { id: resolution.primary.id, name: resolution.primary.name } : null
}

const releaseOtherSessionHolders = (db: StudioDb, nodeId: string, sessionId: string): void => {
  const now = Date.now()
  const cleared = db
    .prepare('SELECT id FROM nodes WHERE id != ? AND session_id = ?')
    .all(nodeId, sessionId) as unknown as Array<{ id: string }>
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
  for (const row of cleared) closeForeignOpenSegments(db.db, String(row.id), now)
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
      closeForeignOpenSegments(db.db, nodeId)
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
  if (node.status === 'stopped' || !node.session_id) return node
  const holder = db
    .prepare("SELECT 1 FROM nodes WHERE session_id = ? AND status != 'stopped' LIMIT 1")
    .get(node.session_id)
  if (!holder) return node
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
  const conflict = describeSessionOwnerConflict(db.db, nodeId, current.session_id)
  if (!conflict) return null
  db.prepare(
    "UPDATE nodes SET session_issue = 'owner_conflict', session_issue_detail = ?, status = 'stopped', updated_at = ? WHERE id = ?"
  ).run(conflict.detail, Date.now(), nodeId)
  return conflict.primary
}
