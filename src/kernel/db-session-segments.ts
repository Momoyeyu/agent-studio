import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatSessionSegment, ChatSessionSegmentKind } from '../shared/chat-types.ts'
import { closeAllOpenSegmentsForNode } from './session-conflict.ts'

interface SegmentRow {
  id: string
  node_id: string
  task_id: string
  seq: number
  kind: ChatSessionSegmentKind
  preset_id: string
  base_preset_id: string | null
  session_id: string | null
  cwd: string
  from_preset_id: string | null
  note: string | null
  started_at: number
  ended_at: number | null
  materialized?: number
}

export interface SegmentNodeRef {
  id: string
  task_id: string
  preset_id: string
  session_id: string | null
  cwd: string
  status?: string
}

export interface SessionSegmentTransition {
  node_id: string
  task_id: string
  previous: ChatSessionSegment | null
  next: ChatSessionSegment
  reason: 'handoff' | 'clear' | 'resume' | 'bound'
}

const listeners = new Set<(transition: SessionSegmentTransition) => void>()

export const onSessionSegmentTransition = (
  listener: (transition: SessionSegmentTransition) => void
): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const notifyTransition = (transition: SessionSegmentTransition): void => {
  for (const listener of listeners) {
    try {
      listener(transition)
    } catch {
      // Timeline notifications are best-effort and must never block session binding.
    }
  }
}

const toSegment = (row: SegmentRow): ChatSessionSegment => ({
  id: String(row.id),
  node_id: String(row.node_id),
  task_id: String(row.task_id),
  seq: Number(row.seq),
  kind: row.kind,
  preset_id: String(row.preset_id),
  base_preset_id: row.base_preset_id === null ? null : String(row.base_preset_id),
  session_id: row.session_id === null ? null : String(row.session_id),
  cwd: String(row.cwd),
  from_preset_id: row.from_preset_id === null ? null : String(row.from_preset_id),
  note: row.note === null ? null : String(row.note),
  started_at: Number(row.started_at),
  ended_at: row.ended_at === null ? null : Number(row.ended_at),
})

export const migrateSessionSegments = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_session_segments (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      preset_id TEXT NOT NULL,
      base_preset_id TEXT,
      session_id TEXT,
      cwd TEXT NOT NULL,
      from_preset_id TEXT,
      note TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      materialized INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_node_session_segments ON node_session_segments(node_id, seq);
  `)
  const cols = db.prepare('PRAGMA table_info(node_session_segments)').all() as Array<{
    name: string
  }>
  if (!cols.some((col) => col.name === 'materialized')) {
    db.exec('ALTER TABLE node_session_segments ADD COLUMN materialized INTEGER NOT NULL DEFAULT 0')
    db.exec('UPDATE node_session_segments SET materialized = 1 WHERE session_id IS NOT NULL')
  }
  try {
    db.prepare(
      `UPDATE node_session_segments SET ended_at = MAX(started_at, ?)
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY session_id ORDER BY COALESCE((SELECT CASE WHEN n.session_id = node_session_segments.session_id THEN 0 ELSE 1 END FROM nodes n WHERE n.id = node_session_segments.node_id), 2) ASC, started_at ASC, rowid ASC
           ) AS rn
           FROM node_session_segments
           WHERE ended_at IS NULL AND session_id IS NOT NULL
         ) WHERE rn > 1
       )`
    ).run(Date.now())
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_node_session_segments_open_session_unique
       ON node_session_segments(session_id) WHERE ended_at IS NULL AND session_id IS NOT NULL`
    )
  } catch {
    // Metadata convergence is best-effort and must never block startup.
  }
}

export const isSessionOpenOnOtherNode = (
  db: DatabaseSync,
  sessionId: string,
  nodeId: string
): boolean =>
  Boolean(
    db
      .prepare(
        'SELECT 1 FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL AND node_id != ? LIMIT 1'
      )
      .get(sessionId, nodeId)
  )

export const closeStaleOpenSegments = (
  db: DatabaseSync,
  sessionId: string,
  excludeNodeId: string,
  now = Date.now()
): void => {
  db.prepare(
    `UPDATE node_session_segments SET ended_at = MAX(started_at, ?)
     WHERE session_id = ? AND ended_at IS NULL AND node_id != ?
       AND node_id IN (SELECT id FROM nodes WHERE status = 'stopped')`
  ).run(now, sessionId, excludeNodeId)
}

export const markSessionSegmentMaterialized = (
  db: DatabaseSync,
  nodeId: string,
  sessionId: string
): void => {
  db.prepare(
    'UPDATE node_session_segments SET materialized = 1 WHERE node_id = ? AND session_id = ?'
  ).run(nodeId, sessionId)
}

export const hasMaterializedSegment = (
  db: DatabaseSync,
  nodeId: string,
  sessionId: string
): boolean =>
  Boolean(
    db
      .prepare(
        'SELECT 1 FROM node_session_segments WHERE node_id = ? AND session_id = ? AND materialized = 1 LIMIT 1'
      )
      .get(nodeId, sessionId)
  )

export const listSessionSegments = (db: DatabaseSync, nodeId: string): ChatSessionSegment[] =>
  (
    db
      .prepare('SELECT * FROM node_session_segments WHERE node_id = ? ORDER BY seq ASC')
      .all(nodeId) as unknown as SegmentRow[]
  ).map(toSegment)

const latestSegment = (db: DatabaseSync, nodeId: string): ChatSessionSegment | null => {
  const row = db
    .prepare('SELECT * FROM node_session_segments WHERE node_id = ? ORDER BY seq DESC LIMIT 1')
    .get(nodeId) as unknown as SegmentRow | undefined
  return row ? toSegment(row) : null
}

const presetBaseId = (db: DatabaseSync, presetId: string): string | null => {
  const row = db.prepare('SELECT base_preset_id FROM command_presets WHERE id = ?').get(presetId) as
    | { base_preset_id?: string | null }
    | undefined
  return row?.base_preset_id ?? null
}

const closeSegment = (
  db: DatabaseSync,
  segment: ChatSessionSegment,
  now: number
): ChatSessionSegment => {
  if (segment.ended_at !== null) return segment
  const endedAt = Math.max(segment.started_at, now)
  db.prepare('UPDATE node_session_segments SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(
    endedAt,
    segment.id
  )
  return { ...segment, ended_at: endedAt }
}

const insertSegment = (
  db: DatabaseSync,
  node: SegmentNodeRef,
  input: {
    kind: ChatSessionSegmentKind
    sessionId: string | null
    fromPresetId?: string | null
    note?: string | null
    startedAt: number
    materialized?: boolean
  }
): ChatSessionSegment => {
  const seqRow = db
    .prepare(
      'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM node_session_segments WHERE node_id = ?'
    )
    .get(node.id) as { next_seq: number }
  const segment: ChatSessionSegment = {
    id: `seg_${randomUUID()}`,
    node_id: node.id,
    task_id: node.task_id,
    seq: Number(seqRow.next_seq),
    kind: input.kind,
    preset_id: node.preset_id,
    base_preset_id: presetBaseId(db, node.preset_id),
    session_id: input.sessionId,
    cwd: node.cwd,
    from_preset_id: input.fromPresetId ?? null,
    note: input.note ?? null,
    started_at: input.startedAt,
    ended_at: null,
  }
  db.prepare(
    `INSERT INTO node_session_segments (
       id, node_id, task_id, seq, kind, preset_id, base_preset_id, session_id, cwd, from_preset_id, note, started_at, ended_at, materialized
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  ).run(
    segment.id,
    segment.node_id,
    segment.task_id,
    segment.seq,
    segment.kind,
    segment.preset_id,
    segment.base_preset_id,
    segment.session_id,
    segment.cwd,
    segment.from_preset_id,
    segment.note,
    segment.started_at,
    input.materialized ? 1 : 0
  )
  return segment
}

const loadNodeRef = (db: DatabaseSync, nodeId: string): SegmentNodeRef | null => {
  const row = db
    .prepare('SELECT id, task_id, preset_id, session_id, cwd, status FROM nodes WHERE id = ?')
    .get(nodeId) as unknown as SegmentNodeRef | undefined
  return row ?? null
}

export const ensureNodeSessionSegment = (
  db: DatabaseSync,
  node: SegmentNodeRef,
  now = Date.now()
): ChatSessionSegment => {
  const sessionId = node.session_id?.trim() || null
  if (sessionId) closeStaleOpenSegments(db, sessionId, node.id, now)
  const latest = latestSegment(db, node.id)
  // An active peer's open segment blocks rebinding here, but never rewrite our own bound segment
  // to null: ownership claims close stopped peers' stale segments before reaching this point.
  if (sessionId && isSessionOpenOnOtherNode(db, sessionId, node.id)) {
    if (latest) return latest
    return insertSegment(db, node, { kind: 'launch', sessionId: null, startedAt: now })
  }
  if (latest && latest.ended_at === null && latest.preset_id === node.preset_id) {
    if (latest.session_id === sessionId && latest.cwd === node.cwd) return latest
    if (latest.session_id === null && sessionId) {
      db.prepare('UPDATE node_session_segments SET session_id = ?, cwd = ? WHERE id = ?').run(
        sessionId,
        node.cwd,
        latest.id
      )
      return { ...latest, session_id: sessionId, cwd: node.cwd }
    }
  }
  if (latest && latest.ended_at !== null && latest.session_id === sessionId && sessionId) {
    if (latest.preset_id === node.preset_id && latest.cwd === node.cwd) {
      db.prepare('UPDATE node_session_segments SET ended_at = NULL WHERE id = ?').run(latest.id)
      return { ...latest, ended_at: null }
    }
  }
  if (latest) closeSegment(db, latest, now)
  return insertSegment(db, node, {
    kind: inferSegmentKind(node, latest, sessionId),
    sessionId,
    startedAt: now,
  })
}

const inferSegmentKind = (
  node: SegmentNodeRef,
  latest: ChatSessionSegment | null,
  sessionId: string | null
): ChatSessionSegmentKind => {
  if (!latest) return 'launch'
  if (latest.preset_id !== node.preset_id) return 'handoff'
  if (node.status === 'stopped') return 'resume'
  return sessionId ? 'clear' : 'launch'
}

export const syncBoundSessionSegment = (
  db: DatabaseSync,
  nodeId: string,
  sessionId: string,
  previousStatus?: string,
  now = Date.now()
): void => {
  const node = loadNodeRef(db, nodeId)
  if (!node) return
  const before = latestSegment(db, nodeId)
  const next = ensureNodeSessionSegment(db, { ...node, session_id: sessionId }, now)
  if (!before || before.id === next.id) {
    if (before?.session_id !== next.session_id) {
      notifyTransition({
        node_id: nodeId,
        task_id: node.task_id,
        previous: before,
        next,
        reason: 'bound',
      })
    }
    return
  }
  const reason = previousStatus === 'stopped' ? 'resume' : 'clear'
  notifyTransition({ node_id: nodeId, task_id: node.task_id, previous: before, next, reason })
}

export const recordHandoffSegment = (
  db: DatabaseSync,
  nodeId: string,
  input: {
    handoff: boolean
    fromPresetId: string
    previousSessionId: string | null
    note: string | null
  },
  now = Date.now()
): ChatSessionSegment | null => {
  const node = loadNodeRef(db, nodeId)
  if (!node) return null
  const latest = latestSegment(db, nodeId)
  let closed: ChatSessionSegment | null = null
  if (latest) {
    if (!latest.session_id && input.previousSessionId) {
      // Bind and close in one UPDATE so the partial open-session index is never violated even if
      // a peer currently holds an open segment on the previous session.
      const endedAt = latest.ended_at ?? Math.max(latest.started_at, now)
      db.prepare('UPDATE node_session_segments SET session_id = ?, ended_at = ? WHERE id = ?').run(
        input.previousSessionId,
        endedAt,
        latest.id
      )
      closed = { ...latest, session_id: input.previousSessionId, ended_at: endedAt }
    } else {
      closed = closeSegment(db, latest, now)
    }
  }
  const sessionId = node.session_id?.trim() || null
  if (sessionId) closeStaleOpenSegments(db, sessionId, nodeId, now)
  closeAllOpenSegmentsForNode(db, nodeId, now)
  const materialized = Boolean(
    sessionId && sessionId === closed?.session_id && hasMaterializedSegment(db, nodeId, sessionId)
  )
  const next = insertSegment(db, node, {
    kind: input.handoff ? 'handoff' : 'launch',
    sessionId,
    fromPresetId: input.fromPresetId,
    note: input.note,
    startedAt: now,
    materialized,
  })
  notifyTransition({
    node_id: nodeId,
    task_id: node.task_id,
    previous: closed,
    next,
    reason: 'handoff',
  })
  return next
}
