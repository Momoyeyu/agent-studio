import type { DatabaseSync } from 'node:sqlite'

export interface ActiveSessionHolder {
  id: string
  name: string
}

export type SessionConflictKind = 'active_binding' | 'open_segment' | 'pending_recovery'

export interface SessionConflictHolder extends ActiveSessionHolder {
  task_id: string
  project_id: string | null
  project_name: string | null
  task_name: string | null
  status: string
  session_id: string | null
  kind: SessionConflictKind
  has_pending_recovery: boolean
}

export interface SessionConflictResolution {
  primary: SessionConflictHolder
  holders: SessionConflictHolder[]
  detail: string
}

const KIND_LABELS: Record<SessionConflictKind, string> = {
  active_binding: '活跃绑定',
  open_segment: '未关闭段',
  pending_recovery: '待恢复',
}

const cleanLabel = (value: unknown): string => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text || '?'
}

export const formatSessionConflictDetail = (holders: readonly SessionConflictHolder[]): string =>
  holders
    .map(
      (holder) =>
        `${cleanLabel(holder.project_name)} / ${cleanLabel(holder.task_name)} / ${cleanLabel(holder.name)} (${cleanLabel(holder.id)}) · 状态：${cleanLabel(holder.status)} · ${KIND_LABELS[holder.kind]}`
    )
    .join('；')

// Conservative zombie definition shared by runtime conflict checks and the open-database repair:
// a holder whose nodes.session_id no longer matches the open segment, with no pending/starting
// recovery for that session, is stale only when exactly one other node still owns that session.
export const reapZombieOpenSegments = (
  db: DatabaseSync,
  sessionId?: string,
  now = Date.now()
): number => {
  const scope = sessionId ? ' AND node_session_segments.session_id = ?' : ''
  const params: Array<string | number> = sessionId ? [now, sessionId] : [now]
  try {
    const result = db
      .prepare(
        `UPDATE node_session_segments
         SET ended_at = MAX(started_at, ?)
         WHERE ended_at IS NULL AND session_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM nodes n
             WHERE n.id = node_session_segments.node_id
               AND (n.session_id IS NULL OR n.session_id != node_session_segments.session_id)
           )
           AND NOT EXISTS (
             SELECT 1 FROM recovery_entries r
             WHERE r.node_id = node_session_segments.node_id
               AND r.session_id = node_session_segments.session_id
               AND r.state IN ('pending', 'starting')
           )
           AND (
             SELECT COUNT(*) FROM nodes o
             WHERE o.id != node_session_segments.node_id
               AND o.session_id = node_session_segments.session_id
           ) = 1${scope}`
      )
      .run(...params)
    return Number(result.changes)
  } catch {
    // Late callbacks after database close must stay best-effort.
    return 0
  }
}

// Close open segments owned by this node whose non-null session id no longer matches the node's
// current binding (e.g. after a fresh start or stop). Pending/starting recovery references stay
// protected so a recoverable holder's segment is not closed underneath it.
export const closeForeignOpenSegments = (
  db: DatabaseSync,
  nodeId: string,
  now = Date.now()
): number => {
  try {
    const row = db.prepare('SELECT session_id FROM nodes WHERE id = ?').get(nodeId) as
      | { session_id: string | null }
      | undefined
    if (!row) return 0
    const keep = typeof row.session_id === 'string' ? row.session_id.trim() : ''
    const recoveryGuard = `AND NOT EXISTS (
    SELECT 1 FROM recovery_entries r
    JOIN nodes n ON n.id = r.node_id
    WHERE r.node_id = node_session_segments.node_id
      AND r.session_id = node_session_segments.session_id
      AND r.state IN ('pending', 'starting')
      AND (n.session_id IS NULL OR n.session_id = node_session_segments.session_id)
  )`
    const result = keep
      ? db
          .prepare(
            `UPDATE node_session_segments
           SET ended_at = MAX(started_at, ?)
           WHERE node_id = ? AND ended_at IS NULL AND session_id IS NOT NULL
             AND session_id != ? ${recoveryGuard}`
          )
          .run(now, nodeId, keep)
      : db
          .prepare(
            `UPDATE node_session_segments
           SET ended_at = MAX(started_at, ?)
           WHERE node_id = ? AND ended_at IS NULL AND session_id IS NOT NULL ${recoveryGuard}`
          )
          .run(now, nodeId)
    return Number(result.changes)
  } catch {
    // Late callbacks after database close must stay best-effort.
    return 0
  }
}

export const closeAllOpenSegmentsForNode = (
  db: DatabaseSync,
  nodeId: string,
  now = Date.now()
): void => {
  db.prepare(
    'UPDATE node_session_segments SET ended_at = MAX(started_at, ?) WHERE node_id = ? AND ended_at IS NULL'
  ).run(now, nodeId)
}

interface ConflictHolderRow {
  id: string
  name: string
  task_id: string
  status: string
  session_id: string | null
  task_name: string | null
  project_id: string | null
  project_name: string | null
  has_pending_recovery: number
}

const classifyConflictKind = (
  sessionId: string | null,
  sid: string,
  hasPendingRecovery: boolean
): SessionConflictKind => {
  if (sessionId === sid) return 'active_binding'
  if (hasPendingRecovery) return 'pending_recovery'
  return 'open_segment'
}

export const listSessionConflictHolders = (
  db: DatabaseSync,
  excludeNodeId: string,
  sessionId: string,
  now = Date.now()
): SessionConflictHolder[] => {
  const sid = sessionId.trim()
  if (!sid) return []
  reapZombieOpenSegments(db, sid, now)
  const rows = db
    .prepare(
      `SELECT n.id, n.name, n.task_id, n.status, n.session_id,
              t.name AS task_name, t.project_id AS project_id, p.name AS project_name,
              EXISTS(
                SELECT 1 FROM recovery_entries r
                WHERE r.node_id = n.id AND r.session_id = ? AND r.state IN ('pending', 'starting')
              ) AS has_pending_recovery
       FROM nodes n
       LEFT JOIN tasks t ON t.id = n.task_id
       LEFT JOIN projects p ON p.id = t.project_id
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
    .all(sid, excludeNodeId, sid, sid, sid) as unknown as ConflictHolderRow[]
  return rows.map((row) => {
    const sessionIdValue = row.session_id === null ? null : String(row.session_id)
    const hasPending = Number(row.has_pending_recovery) > 0
    return {
      id: String(row.id),
      name: String(row.name ?? row.id),
      task_id: String(row.task_id),
      project_id: row.project_id === null ? null : String(row.project_id),
      project_name: row.project_name === null ? null : String(row.project_name),
      task_name: row.task_name === null ? null : String(row.task_name),
      status: String(row.status),
      session_id: sessionIdValue,
      kind: classifyConflictKind(sessionIdValue, sid, hasPending),
      has_pending_recovery: hasPending,
    }
  })
}

const findEarliestLegalSegmentOwner = (db: DatabaseSync, sessionId: string): string | null => {
  const row = db
    .prepare(
      `SELECT n.id AS id
       FROM node_session_segments s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.session_id = ?
         AND (
           n.session_id = ?
           OR EXISTS(
             SELECT 1 FROM recovery_entries r
             WHERE r.node_id = n.id AND r.session_id = ? AND r.state IN ('pending', 'starting')
           )
         )
       ORDER BY s.started_at ASC, s.rowid ASC
       LIMIT 1`
    )
    .get(sessionId, sessionId, sessionId) as { id?: string } | undefined
  return row?.id ? String(row.id) : null
}

const selectPrimaryHolder = (
  db: DatabaseSync,
  nodeId: string,
  sessionId: string,
  holders: SessionConflictHolder[],
  earliestId: string | null,
  options: { reclaimStopped?: boolean; strict?: boolean }
): SessionConflictHolder | null => {
  if (holders.length === 0) return null
  const active = holders.find((holder) => holder.status !== 'stopped') ?? null
  const pendingRecovery = holders.find((holder) => holder.has_pending_recovery) ?? null
  if (!options.strict && earliestId === nodeId) return active ?? pendingRecovery
  if (!options.strict && options.reclaimStopped && !active) {
    if (pendingRecovery) return pendingRecovery
    const boundHolder = holders.find((holder) => holder.session_id?.trim() === sessionId)
    if (!boundHolder) return null
    const self = db.prepare('SELECT session_id FROM nodes WHERE id = ?').get(nodeId) as
      | { session_id: string | null }
      | undefined
    if (self?.session_id?.trim() === sessionId) return null
  }
  const earliestHolder = earliestId ? holders.find((holder) => holder.id === earliestId) : undefined
  return (
    earliestHolder ??
    active ??
    holders.find((holder) => holder.session_id?.trim() === sessionId) ??
    holders[0] ??
    null
  )
}

export const describeSessionOwnerConflict = (
  db: DatabaseSync,
  excludeNodeId: string,
  sessionId: string,
  options: { reclaimStopped?: boolean; strict?: boolean } = {},
  now = Date.now()
): SessionConflictResolution | null => {
  const sid = sessionId.trim()
  if (!sid) return null
  const holders = listSessionConflictHolders(db, excludeNodeId, sid, now)
  if (holders.length === 0) return null
  const earliestId = findEarliestLegalSegmentOwner(db, sid)
  const primary = selectPrimaryHolder(db, excludeNodeId, sid, holders, earliestId, options)
  if (!primary) return null
  const ordered = [primary, ...holders.filter((holder) => holder.id !== primary.id)]
  return { primary, holders: ordered, detail: formatSessionConflictDetail(ordered) }
}

// Open-database repair: close conservative zombie segments, then clear owner_conflict on stopped
// nodes that no longer have any holder under the corrected ownership rules. Idempotent.
export const migrateZombieSessionSegments = (db: DatabaseSync): void => {
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      reapZombieOpenSegments(db)
      const rows = db
        .prepare(
          "SELECT id, session_id FROM nodes WHERE session_issue = 'owner_conflict' AND status = 'stopped'"
        )
        .all() as unknown as Array<{ id: string; session_id: string | null }>
      const clear = db.prepare(
        "UPDATE nodes SET session_issue = NULL, session_issue_detail = NULL WHERE id = ? AND session_issue = 'owner_conflict' AND status = 'stopped'"
      )
      for (const row of rows) {
        const sid = typeof row.session_id === 'string' ? row.session_id.trim() : ''
        if (sid && describeSessionOwnerConflict(db, String(row.id), sid, { strict: true })) continue
        clear.run(String(row.id))
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } catch {
    // Never block startup on a metadata repair.
  }
}
