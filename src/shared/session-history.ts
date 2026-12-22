import type { ChatSessionSegment, ChatSessionSegmentKind } from './chat-types.ts'
import type { AgentNode } from './types.ts'

export const SESSION_HISTORY_DEFAULT_LIMIT = 20
export const SESSION_HISTORY_MAX_LIMIT = 50

export type HandoffLinkOutcome = 'switching' | 'switched' | 'failed'
export type HandoffReturnStatus = 'returned' | 'failed'

/** Predecessor launch summary. Raw startup commands and environment never leave the kernel. */
export interface HandoffSourceSummary {
  preset_id: string
  model: string | null
  mode: string
  cwd: string
  custom_command: boolean
}

/** Recorded only for handoffs made by 0.8.13 or later; legacy handoff rows carry `null`. */
export interface SessionHandoffLink {
  previous_segment_id: string | null
  previous_seq: number | null
  previous_session_id: string | null
  outcome: HandoffLinkOutcome
  return_status: HandoffReturnStatus | null
  returned_segment_id: string | null
  has_brief: boolean
  source: HandoffSourceSummary | null
}

export interface SessionHistoryEntry {
  segment_id: string
  seq: number
  kind: ChatSessionSegmentKind
  preset_id: string
  base_preset_id: string | null
  session_id: string | null
  cwd: string
  from_preset_id: string | null
  /**
   * CLI labels of a linked handoff (`from → to`), never a raw startup command. Withheld (`null`)
   * for legacy rows, whose stored labels may embed one.
   */
  note: string | null
  started_at: number
  ended_at: number | null
  handoff: SessionHandoffLink | null
  /** Set on `return` segments: the handoff destination this return undid. */
  returned_from: { segment_id: string; seq: number | null } | null
}

/**
 * Eligibility reasons in evaluation order; the first failing gate wins. History eligibility never
 * probes CLIs, so `cli_unavailable` is only reported by a return attempt. `start_failed` is only
 * reported when the predecessor launch failed after every gate passed. A predecessor started with
 * a custom command stays history-only: the command is never stored, so it cannot be relaunched.
 */
export const HANDOFF_RETURN_BLOCKS = [
  'in_progress',
  'already_returned',
  'not_latest',
  'not_linked',
  'not_switched',
  'no_previous_session',
  'custom_command',
  'task_read_only',
  'cwd_missing',
  'resume_unsupported',
  'transcript_missing',
  'session_claimed',
  'draft_pending',
  'cli_unavailable',
] as const

export type HandoffReturnBlock = (typeof HANDOFF_RETURN_BLOCKS)[number]
export type HandoffReturnErrorReason = HandoffReturnBlock | 'start_failed'

export const HANDOFF_RETURN_ERROR_PREFIX = 'handoff_return.'

export const handoffReturnErrorCode = (reason: HandoffReturnErrorReason): string =>
  `${HANDOFF_RETURN_ERROR_PREFIX}${reason}`

export const parseHandoffReturnError = (
  code: string | null | undefined
): HandoffReturnErrorReason | null => {
  if (!code?.startsWith(HANDOFF_RETURN_ERROR_PREFIX)) return null
  const reason = code.slice(HANDOFF_RETURN_ERROR_PREFIX.length)
  if (reason === 'start_failed') return reason
  return (HANDOFF_RETURN_BLOCKS as readonly string[]).includes(reason)
    ? (reason as HandoffReturnBlock)
    : null
}

export interface HandoffReturnTarget {
  segment_id: string
  seq: number
  session_id: string
  preset_id: string
  cwd: string
}

/** Evaluated for the node's latest segment only. */
export interface HandoffReturnEligibility {
  segment_id: string
  available: boolean
  reason: HandoffReturnBlock | null
  target: HandoffReturnTarget | null
}

export interface SessionHistoryInput {
  task_id: string
  target: string
  before_seq?: number | null
  limit?: number | null
}

export interface SessionHistoryPage {
  node_id: string
  /** Newest first. */
  entries: SessionHistoryEntry[]
  /** Pass as `before_seq` to read older entries; `null` when the start of history was reached. */
  next_before_seq: number | null
  /** Desktop callers only. `null` when the latest entry is not a linked handoff destination. */
  return_eligibility?: HandoffReturnEligibility | null
}

export interface SessionSourcesInput {
  task_id: string
  target: string
  segment_id: string
}

/** Validated local locations only; contents are never read or returned. */
export interface SessionSources {
  segment_id: string
  handoff_file: string | null
  note_file: string | null
  terminal_file: string | null
  transcripts: string[]
  previous: { segment_id: string; transcripts: string[] } | null
}

export interface HandoffReturnInput {
  task_id: string
  target: string
  /** The latest handoff destination the user saw; guards stale clicks and double submissions. */
  segment_id: string
}

export interface HandoffReturnResult {
  node: AgentNode
  segment: ChatSessionSegment
  previous_segment_id: string
}
