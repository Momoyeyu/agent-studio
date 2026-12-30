import type { AgentNode, ChatSessionSegment } from '../shared/types.ts'
import { createChatParser } from './chat-parsers.ts'
import {
  locateCodexHistoryTranscripts,
  locateSegmentTranscript,
  resolveSegmentPreset,
  type SafeTranscriptFile,
} from './chat-source.ts'
import { isSqliteChatPath } from './chat-sqlite.ts'
import { readJsonlWindowBackwards } from './chat-tailer.ts'
import type { StudioDb } from './db.ts'
import { listSessionSegments } from './db-session-segments.ts'
import {
  listUserMessagesToReconcile,
  UNCONFIRMED_USER_MESSAGE_WINDOW_MS,
  type UserMessageRow,
} from './db-user-messages.ts'

const MAX_RECONCILE_ROWS = 500
const MAX_WINDOWS_PER_FILE = 4
// Harness timestamps come from the same host clock, but a turn can be stamped slightly before
// Studio's insert commit; keep a generous skew allowance so a landed prompt is never missed.
const CLOCK_TOLERANCE_MS = 60_000
const PREFIX_MATCH_CHARS = 512

export interface FlaggedUserMessage {
  task_id: string
  node_id: string
}

interface TranscriptUserTurn {
  text: string
  created_at: number | null
  consumed: boolean
}

interface SegmentScan {
  turns: TranscriptUserTurn[]
  // Earliest timestamp proven to be covered by the scan; -Infinity when the whole file was read.
  // null means the scan could not establish coverage, so absence proves nothing.
  coveredFrom: number | null
}

interface RowAudit {
  row: UserMessageRow
  owners: number
  absentProofs: number
  landed: boolean
}

const normalize = (value: string): string => value.replaceAll('\r\n', '\n').trim()

const textMatches = (sent: string, incoming: string): boolean => {
  if (!sent || !incoming) return false
  if (sent === incoming) return true
  return (
    sent.length > PREFIX_MATCH_CHARS &&
    sent.slice(0, PREFIX_MATCH_CHARS) === incoming.slice(0, PREFIX_MATCH_CHARS)
  )
}

const locateReconcileFiles = (
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment,
  brand: string
): SafeTranscriptFile[] => {
  if (brand === 'codex') return locateCodexHistoryTranscripts(db, node, segment, null)
  const file = locateSegmentTranscript(db, node, segment)
  return file ? [file] : []
}

const scanTranscript = (
  file: SafeTranscriptFile,
  brand: string,
  oldestNeededAt: number
): SegmentScan | null => {
  // SQLite-backed (OpenCode) and single-document (Gemini/Qwen) logs are not line-scannable here.
  if (isSqliteChatPath(file.realPath)) return null
  const parser = createChatParser(brand)
  if (parser.parseDocument) return null

  const turns: TranscriptUserTurn[] = []
  let offset = file.stat.size
  let oldestSeen: number | null = null
  for (let page = 0; page < MAX_WINDOWS_PER_FILE; page += 1) {
    const win = readJsonlWindowBackwards(file.realPath, offset, parser)
    for (const item of win.items) {
      if (item.created_at !== null && (oldestSeen === null || item.created_at < oldestSeen)) {
        oldestSeen = item.created_at
      }
      if (item.kind === 'user') {
        turns.push({ text: normalize(item.text), created_at: item.created_at, consumed: false })
      }
    }
    if (win.reachedStart) return { turns, coveredFrom: Number.NEGATIVE_INFINITY }
    if (oldestSeen !== null && oldestSeen <= oldestNeededAt) {
      return { turns, coveredFrom: oldestSeen }
    }
    if (win.nextOffset >= offset) break
    offset = win.nextOffset
  }
  return { turns, coveredFrom: null }
}

const scanSegment = (
  db: StudioDb,
  node: AgentNode,
  segment: ChatSessionSegment,
  oldestNeededAt: number
): SegmentScan | null => {
  if (!segment.session_id) return null
  const { brand } = resolveSegmentPreset(db, node, segment)
  const files = locateReconcileFiles(db, node, segment, brand)
  if (files.length === 0) return null

  const turns: TranscriptUserTurn[] = []
  let coveredFrom = Number.NEGATIVE_INFINITY
  for (const file of files) {
    const scanned = scanTranscript(file, brand, oldestNeededAt)
    if (!scanned || scanned.coveredFrom === null) return null
    coveredFrom = Math.max(coveredFrom, scanned.coveredFrom)
    turns.push(...scanned.turns)
  }
  turns.sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
  return { turns, coveredFrom }
}

const segmentsCovering = (
  segments: readonly ChatSessionSegment[],
  createdAt: number
): ChatSessionSegment[] =>
  segments.filter(
    (segment) =>
      createdAt >= segment.started_at &&
      (segment.ended_at === null || createdAt <= segment.ended_at)
  )

const auditSegmentRows = (
  scan: SegmentScan,
  segRows: readonly UserMessageRow[],
  audits: Map<string, RowAudit>,
  db: StudioDb
): void => {
  for (const row of segRows) {
    const audit = audits.get(row.id)
    if (!audit || audit.landed) continue
    const sent = normalize(row.body)
    const earliest = row.created_at - CLOCK_TOLERANCE_MS
    const match = scan.turns.find(
      (turn) =>
        !turn.consumed &&
        (turn.created_at === null || turn.created_at >= earliest) &&
        textMatches(sent, turn.text)
    )
    if (match) {
      match.consumed = true
      audit.landed = true
      if (row.delivery !== 'delivered') db.setMessageDelivery(row.id, 'delivered')
      continue
    }
    // Only a scan that reached back past this prompt can prove it never landed in this segment.
    if (scan.coveredFrom !== null && earliest >= scan.coveredFrom) audit.absentProofs += 1
  }
}

const reconcileNodeRows = (
  db: StudioDb,
  nodeId: string,
  rows: readonly UserMessageRow[]
): FlaggedUserMessage[] => {
  const node = db.getNode(nodeId)
  if (!node) return []
  const segments = listSessionSegments(db.db, nodeId)
  const audits = new Map<string, RowAudit>()
  const bySegment = new Map<string, { segment: ChatSessionSegment; rows: UserMessageRow[] }>()
  for (const row of rows) {
    const owners = segmentsCovering(segments, row.created_at)
    audits.set(row.id, { row, owners: owners.length, absentProofs: 0, landed: false })
    for (const segment of owners) {
      const bucket = bySegment.get(segment.id)
      if (bucket) bucket.rows.push(row)
      else bySegment.set(segment.id, { segment, rows: [row] })
    }
  }

  for (const { segment, rows: segRows } of bySegment.values()) {
    const oldestNeededAt = (segRows[0]?.created_at ?? 0) - CLOCK_TOLERANCE_MS
    const scan = scanSegment(db, node, segment, oldestNeededAt)
    if (scan) auditSegmentRows(scan, segRows, audits, db)
  }

  const flagged: FlaggedUserMessage[] = []
  for (const { row, owners, absentProofs, landed } of audits.values()) {
    // Flag only when every segment that could own this prompt proves it never landed.
    if (landed || owners === 0 || absentProofs < owners) continue
    // `pending` means Studio never wrote the bytes; startup failing stamps `kernel_restart`.
    if (row.delivery === 'pending') continue
    db.setMessageDelivery(row.id, 'failed', 'not_in_session_log')
    flagged.push({ task_id: row.task_id, node_id: row.to_node_id })
  }
  return flagged
}

/**
 * Startup audit of recent direct user prompts against the owning session segment's log.
 * Landed prompts are promoted to `delivered`; prompts proven absent are flagged `failed`
 * (`not_in_session_log`) for explicit user-confirmed resend. Never resends, and is a no-op
 * whenever no segment covers the prompt, the log is unavailable, or the scan cannot reach back.
 */
export const reconcileUserMessageDelivery = (
  db: StudioDb,
  now = Date.now()
): FlaggedUserMessage[] => {
  try {
    const rows = listUserMessagesToReconcile(
      db,
      now - UNCONFIRMED_USER_MESSAGE_WINDOW_MS,
      MAX_RECONCILE_ROWS
    )
    const byNode = new Map<string, UserMessageRow[]>()
    for (const row of rows) {
      const list = byNode.get(row.to_node_id)
      if (list) list.push(row)
      else byNode.set(row.to_node_id, [row])
    }
    const flagged: FlaggedUserMessage[] = []
    for (const [nodeId, nodeRows] of byNode) {
      flagged.push(...reconcileNodeRows(db, nodeId, nodeRows))
    }
    return flagged
  } catch {
    // Reconciliation is a best-effort audit; it must never block kernel startup.
    return []
  }
}
