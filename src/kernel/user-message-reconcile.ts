import type { AgentNode, ChatSessionSegment } from '../shared/types.ts'
import { capField } from './chat-parser-utils.ts'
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

export interface FlaggedUserMessage {
  task_id: string
  node_id: string
}

interface TranscriptUserTurn {
  text: string
  created_at: number | null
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
    if (win.readFailed) return null
    for (const item of win.items) {
      if (item.created_at !== null && (oldestSeen === null || item.created_at < oldestSeen)) {
        oldestSeen = item.created_at
      }
      if (item.kind === 'user') {
        turns.push({ text: normalize(item.text), created_at: item.created_at })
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

const closestAttempt = (rows: RowAudit[], at: number | null) => {
  if (at === null) return 0
  let best = -1
  let distance = Infinity
  for (const [index, { row }] of rows.entries()) {
    if (row.attempted_at > at + CLOCK_TOLERANCE_MS) break
    const delta = Math.abs(row.attempted_at - at)
    if (delta > distance) break
    if (delta === distance) continue
    best = index
    distance = delta
  }
  return best
}

const auditSegmentRows = (
  scan: SegmentScan,
  segRows: readonly UserMessageRow[],
  audits: Map<string, RowAudit>,
  db: StudioDb
): void => {
  const byText = new Map<string, RowAudit[]>()
  for (const row of segRows) {
    const audit = audits.get(row.id)
    if (!audit || audit.landed) continue
    if (scan.coveredFrom !== null && row.attempted_at - CLOCK_TOLERANCE_MS >= scan.coveredFrom)
      audit.absentProofs++
    const sent = capField(normalize(row.body)).text
    if (!sent) continue
    const matching = byText.get(sent)
    if (matching) matching.push(audit)
    else byText.set(sent, [audit])
  }
  for (const turn of scan.turns) {
    const candidates = byText.get(turn.text)
    if (!candidates?.length) continue
    const index = closestAttempt(candidates, turn.created_at)
    if (index < 0) continue
    const [match] = candidates.splice(index, 1)
    if (!match) continue
    match.landed = true
    if (match.row.delivery !== 'delivered') db.setMessageDelivery(match.row.id, 'delivered')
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
    const owners = segmentsCovering(segments, row.attempted_at)
    audits.set(row.id, { row, owners: owners.length, absentProofs: 0, landed: false })
    for (const segment of owners) {
      const bucket = bySegment.get(segment.id)
      if (bucket) bucket.rows.push(row)
      else bySegment.set(segment.id, { segment, rows: [row] })
    }
  }

  for (const { segment, rows: segRows } of bySegment.values()) {
    const oldestNeededAt = (segRows[0]?.attempted_at ?? 0) - CLOCK_TOLERANCE_MS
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
