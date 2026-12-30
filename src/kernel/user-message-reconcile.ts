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
import { latestSegment } from './db-session-segments.ts'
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

interface ScanResult {
  turns: TranscriptUserTurn[]
  // Earliest timestamp proven to be covered by the scan; -Infinity when the whole file was read.
  // null means the scan could not establish coverage, so absence proves nothing.
  coveredFrom: number | null
}

const scanTranscript = (
  file: SafeTranscriptFile,
  brand: string,
  oldestNeededAt: number
): ScanResult | null => {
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

const reconcileNodeRows = (
  db: StudioDb,
  nodeId: string,
  rows: readonly UserMessageRow[]
): FlaggedUserMessage[] => {
  const node = db.getNode(nodeId)
  if (!node) return []
  const segment = latestSegment(db.db, nodeId)
  if (!segment?.session_id) return []
  const { brand } = resolveSegmentPreset(db, node, segment)
  const files = locateReconcileFiles(db, node, segment, brand)
  if (files.length === 0) return []

  const oldestNeededAt = (rows[0]?.created_at ?? 0) - CLOCK_TOLERANCE_MS
  const turns: TranscriptUserTurn[] = []
  let coveredFrom: number | null = Number.NEGATIVE_INFINITY
  for (const file of files) {
    const scanned = scanTranscript(file, brand, oldestNeededAt)
    if (!scanned || scanned.coveredFrom === null) return []
    coveredFrom = coveredFrom === null ? null : Math.max(coveredFrom, scanned.coveredFrom)
    turns.push(...scanned.turns)
  }
  turns.sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))

  const flagged: FlaggedUserMessage[] = []
  for (const row of rows) {
    const sent = normalize(row.body)
    const earliest = row.created_at - CLOCK_TOLERANCE_MS
    const match = turns.find(
      (turn) =>
        !turn.consumed &&
        (turn.created_at === null || turn.created_at >= earliest) &&
        textMatches(sent, turn.text)
    )
    if (match) {
      match.consumed = true
      if (row.delivery !== 'delivered') db.setMessageDelivery(row.id, 'delivered')
      continue
    }
    // Only a scan that reached back past this prompt can prove it never landed.
    if (coveredFrom === null || earliest < coveredFrom) continue
    // `pending` means Studio never wrote the bytes; startup failing stamps `kernel_restart`.
    if (row.delivery === 'pending') continue
    db.setMessageDelivery(row.id, 'failed', 'not_in_session_log')
    flagged.push({ task_id: row.task_id, node_id: row.to_node_id })
  }
  return flagged
}

/**
 * Startup audit of recent direct user prompts against the resumed harness session log.
 * Landed prompts are promoted to `delivered`; prompts proven absent are flagged `failed`
 * (`not_in_session_log`) for explicit user-confirmed resend. Never resends, and is a no-op
 * whenever the session log is unavailable or the scan cannot reach back far enough.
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
