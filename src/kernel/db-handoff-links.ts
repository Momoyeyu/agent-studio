import type { DatabaseSync } from 'node:sqlite'
import type { ChatSessionSegment } from '../shared/chat-types.ts'
import {
  type HandoffLinkOutcome,
  type HandoffReturnStatus,
  type HandoffSourceSummary,
  SESSION_HISTORY_DEFAULT_LIMIT,
  SESSION_HISTORY_MAX_LIMIT,
  type SessionHandoffLink,
  type SessionHistoryEntry,
} from '../shared/session-history.ts'
import type { AgentNode } from '../shared/types.ts'

/**
 * Predecessor launch fields that a one-step return restores. A custom startup command can embed
 * credentials, so it is never stored: such predecessors stay history-only (`custom_command`).
 */
export interface HandoffSourceLaunch {
  preset_id: string
  model: string | null
  mode: string
  cwd: string
  custom_command: boolean
  detected_model: string | null
  detected_model_source: AgentNode['detected_model_source']
  worktree_managed: boolean | null
  worktree_branch: string | null
  worktree_base: string | null
  worktree_repo_root: string | null
  effort: string | null
  swarm: boolean | null
}

export interface HandoffLinkRecord {
  segment_id: string
  node_id: string
  previous_segment_id: string | null
  previous_session_id: string | null
  handoff_file: string | null
  source_launch: HandoffSourceLaunch | null
  outcome: HandoffLinkOutcome
  return_status: HandoffReturnStatus | null
  return_error: string | null
  returned_segment_id: string | null
  created_at: number
  updated_at: number
}

export interface NewHandoffLink {
  segmentId: string
  nodeId: string
  previousSegmentId: string | null
  previousSessionId: string | null
  handoffFile: string | null
  sourceLaunch: HandoffSourceLaunch
}

const RETURN_ERROR_CHARS = 480

export const migrateHandoffLinks = (db: DatabaseSync): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_handoff_links (
      segment_id TEXT PRIMARY KEY REFERENCES node_session_segments(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      previous_segment_id TEXT,
      previous_session_id TEXT,
      handoff_file TEXT,
      source_launch TEXT NOT NULL,
      outcome TEXT NOT NULL,
      return_status TEXT,
      return_error TEXT,
      returned_segment_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_node_handoff_links_returned
      ON node_handoff_links(returned_segment_id) WHERE returned_segment_id IS NOT NULL;
  `)
}

export const toHandoffSourceLaunch = (
  node: Pick<
    AgentNode,
    | 'preset_id'
    | 'model'
    | 'mode'
    | 'cwd'
    | 'startup_command'
    | 'detected_model'
    | 'detected_model_source'
    | 'worktree_managed'
    | 'worktree_branch'
    | 'worktree_base'
    | 'worktree_repo_root'
    | 'effort'
    | 'swarm'
  >
): HandoffSourceLaunch => ({
  preset_id: node.preset_id,
  model: node.model ?? null,
  mode: node.mode ?? 'default',
  cwd: node.cwd,
  custom_command: Boolean(node.startup_command?.trim()),
  detected_model: node.detected_model ?? null,
  detected_model_source: node.detected_model_source ?? null,
  worktree_managed: node.worktree_managed ?? null,
  worktree_branch: node.worktree_branch ?? null,
  worktree_base: node.worktree_base ?? null,
  worktree_repo_root: node.worktree_repo_root ?? null,
  effort: node.effort ?? null,
  swarm: node.swarm ?? null,
})

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null

const parseSourceLaunch = (raw: unknown): HandoffSourceLaunch | null => {
  if (typeof raw !== 'string') return null
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    if (typeof value.preset_id !== 'string' || !value.preset_id) return null
    if (typeof value.cwd !== 'string' || !value.cwd) return null
    const source = value.detected_model_source
    return {
      preset_id: value.preset_id,
      model: stringOrNull(value.model),
      mode: stringOrNull(value.mode) ?? 'default',
      cwd: value.cwd,
      custom_command: value.custom_command === true,
      detected_model: stringOrNull(value.detected_model),
      detected_model_source: source === 'config' || source === 'session' ? source : null,
      worktree_managed: typeof value.worktree_managed === 'boolean' ? value.worktree_managed : null,
      worktree_branch: stringOrNull(value.worktree_branch),
      worktree_base: stringOrNull(value.worktree_base),
      worktree_repo_root: stringOrNull(value.worktree_repo_root),
      effort: stringOrNull(value.effort),
      swarm: typeof value.swarm === 'boolean' ? value.swarm : null,
    }
  } catch {
    return null
  }
}

const toOutcome = (value: unknown): HandoffLinkOutcome =>
  value === 'switched' || value === 'failed' ? value : 'switching'

const toReturnStatus = (value: unknown): HandoffReturnStatus | null =>
  value === 'returned' || value === 'failed' ? value : null

const toLinkRecord = (row: Record<string, unknown>): HandoffLinkRecord => ({
  segment_id: String(row.segment_id),
  node_id: String(row.node_id),
  previous_segment_id: stringOrNull(row.previous_segment_id),
  previous_session_id: stringOrNull(row.previous_session_id),
  handoff_file: stringOrNull(row.handoff_file),
  source_launch: parseSourceLaunch(row.source_launch),
  outcome: toOutcome(row.outcome),
  return_status: toReturnStatus(row.return_status),
  return_error: stringOrNull(row.return_error),
  returned_segment_id: stringOrNull(row.returned_segment_id),
  created_at: Number(row.created_at),
  updated_at: Number(row.updated_at),
})

export const insertHandoffLink = (db: DatabaseSync, link: NewHandoffLink, now = Date.now()) => {
  db.prepare(
    `INSERT INTO node_handoff_links (
       segment_id, node_id, previous_segment_id, previous_session_id, handoff_file, source_launch,
       outcome, return_status, return_error, returned_segment_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'switching', NULL, NULL, NULL, ?, ?)`
  ).run(
    link.segmentId,
    link.nodeId,
    link.previousSegmentId,
    link.previousSessionId,
    link.handoffFile,
    JSON.stringify(link.sourceLaunch),
    now,
    now
  )
}

/** Settles a handoff that is still switching; a settled outcome never changes again. */
export const settleHandoffLink = (
  db: DatabaseSync,
  segmentId: string,
  outcome: Exclude<HandoffLinkOutcome, 'switching'>,
  now = Date.now()
): boolean =>
  Number(
    db
      .prepare(
        `UPDATE node_handoff_links SET outcome = ?, updated_at = ?
         WHERE segment_id = ? AND outcome = 'switching'`
      )
      .run(outcome, now, segmentId).changes
  ) > 0

export const getHandoffLink = (db: DatabaseSync, segmentId: string): HandoffLinkRecord | null => {
  const row = db.prepare('SELECT * FROM node_handoff_links WHERE segment_id = ?').get(segmentId) as
    | Record<string, unknown>
    | undefined
  return row ? toLinkRecord(row) : null
}

export const markHandoffReturned = (
  db: DatabaseSync,
  segmentId: string,
  returnedSegmentId: string,
  now = Date.now()
): boolean =>
  Number(
    db
      .prepare(
        `UPDATE node_handoff_links
         SET return_status = 'returned', return_error = NULL, returned_segment_id = ?, updated_at = ?
         WHERE segment_id = ? AND outcome = 'switched'
           AND (return_status IS NULL OR return_status = 'failed')`
      )
      .run(returnedSegmentId, now, segmentId).changes
  ) > 0

export const markHandoffReturnFailed = (
  db: DatabaseSync,
  segmentId: string,
  error: string,
  now = Date.now()
): void => {
  db.prepare(
    `UPDATE node_handoff_links
     SET return_status = 'failed', return_error = ?, returned_segment_id = NULL, updated_at = ?
     WHERE segment_id = ?`
  ).run(error.slice(0, RETURN_ERROR_CHARS), now, segmentId)
}

const toSourceSummary = (source: HandoffSourceLaunch | null): HandoffSourceSummary | null =>
  source
    ? {
        preset_id: source.preset_id,
        model: source.model,
        mode: source.mode,
        cwd: source.cwd,
        custom_command: source.custom_command,
      }
    : null

const toPublicLink = (row: Record<string, unknown>): SessionHandoffLink | null => {
  if (row.l_outcome === null || row.l_outcome === undefined) return null
  return {
    previous_segment_id: stringOrNull(row.l_previous_segment_id),
    previous_seq: row.l_previous_seq === null ? null : Number(row.l_previous_seq),
    previous_session_id: stringOrNull(row.l_previous_session_id),
    outcome: toOutcome(row.l_outcome),
    return_status: toReturnStatus(row.l_return_status),
    returned_segment_id: stringOrNull(row.l_returned_segment_id),
    has_brief: Boolean(stringOrNull(row.l_handoff_file)),
    source: toSourceSummary(parseSourceLaunch(row.l_source_launch)),
  }
}

const toHistoryEntry = (row: Record<string, unknown>): SessionHistoryEntry => ({
  segment_id: String(row.id),
  seq: Number(row.seq),
  kind: row.kind as ChatSessionSegment['kind'],
  preset_id: String(row.preset_id),
  base_preset_id: stringOrNull(row.base_preset_id),
  session_id: stringOrNull(row.session_id),
  cwd: String(row.cwd),
  from_preset_id: stringOrNull(row.from_preset_id),
  // Legacy notes may embed a raw custom startup command; linked rows store credential-free labels.
  note: typeof row.note === 'string' && row.l_outcome ? row.note : null,
  started_at: Number(row.started_at),
  ended_at: row.ended_at === null ? null : Number(row.ended_at),
  handoff: toPublicLink(row),
  returned_from:
    typeof row.r_segment_id === 'string'
      ? { segment_id: row.r_segment_id, seq: row.r_seq === null ? null : Number(row.r_seq) }
      : null,
})

export const clampHistoryLimit = (limit: number | null | undefined): number => {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return SESSION_HISTORY_DEFAULT_LIMIT
  return Math.min(SESSION_HISTORY_MAX_LIMIT, Math.max(1, Math.floor(limit)))
}

// Keyset page over idx_node_session_segments(node_id, seq); links join by primary key and by the
// partial returned-segment index, so a page never scans the whole history.
export const SESSION_HISTORY_PAGE_SQL = `
  SELECT s.id, s.seq, s.kind, s.preset_id, s.base_preset_id, s.session_id, s.cwd, s.from_preset_id,
         s.note, s.started_at, s.ended_at,
         l.previous_segment_id AS l_previous_segment_id, p.seq AS l_previous_seq,
         l.previous_session_id AS l_previous_session_id, l.outcome AS l_outcome,
         l.return_status AS l_return_status, l.returned_segment_id AS l_returned_segment_id,
         l.handoff_file AS l_handoff_file, l.source_launch AS l_source_launch,
         r.segment_id AS r_segment_id, rs.seq AS r_seq
  FROM node_session_segments s
  LEFT JOIN node_handoff_links l ON l.segment_id = s.id AND l.node_id = s.node_id
  LEFT JOIN node_session_segments p ON p.id = l.previous_segment_id AND p.node_id = s.node_id
  LEFT JOIN node_handoff_links r ON r.returned_segment_id = s.id AND r.node_id = s.node_id
  LEFT JOIN node_session_segments rs ON rs.id = r.segment_id
  WHERE s.node_id = ? AND s.seq < ?
  ORDER BY s.seq DESC
  LIMIT ?`

export const listSessionHistory = (
  db: DatabaseSync,
  nodeId: string,
  options: { beforeSeq?: number | null; limit?: number | null } = {}
): { entries: SessionHistoryEntry[]; nextBeforeSeq: number | null } => {
  const limit = clampHistoryLimit(options.limit)
  const beforeSeq =
    typeof options.beforeSeq === 'number' && Number.isFinite(options.beforeSeq)
      ? Math.floor(options.beforeSeq)
      : Number.MAX_SAFE_INTEGER
  const rows = db.prepare(SESSION_HISTORY_PAGE_SQL).all(nodeId, beforeSeq, limit + 1) as Array<
    Record<string, unknown>
  >
  const entries = rows.slice(0, limit).map(toHistoryEntry)
  const hasMore = rows.length > limit
  return { entries, nextBeforeSeq: hasMore ? (entries.at(-1)?.seq ?? null) : null }
}
