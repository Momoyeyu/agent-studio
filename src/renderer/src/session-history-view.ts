import type { ChatSessionSegmentKind } from '../../shared/chat-types.ts'
import { formatShortSessionId } from '../../shared/presets.ts'
import {
  type HandoffLinkOutcome,
  type HandoffReturnBlock,
  type HandoffReturnEligibility,
  type HandoffReturnErrorReason,
  type HandoffReturnStatus,
  type HandoffReturnTarget,
  parseHandoffReturnError,
  type SessionHistoryEntry,
  type SessionHistoryPage,
  type SessionSources,
} from '../../shared/session-history.ts'
import type { CommandPreset } from '../../shared/types.ts'
import { formatReportTimestamp } from './reports-types.ts'

/** Kernel messages are English fallbacks; the desktop always shows this wording instead. */
export const HANDOFF_RETURN_REASON_TEXT: Record<HandoffReturnErrorReason, string> = {
  in_progress: '该 Agent 正在切换会话，请稍后再试',
  already_returned: '这次接力已返回过，不能重复返回',
  not_latest: '之后已有新的会话，只能从最新一次接力返回',
  not_linked: '这次接力没有记录前序会话，无法返回',
  not_switched: '这次接力未完成切换，无法返回',
  no_previous_session: '接力前的会话未记录或已不可用',
  custom_command: '接力前的会话使用自定义启动指令，仅可查看历史',
  task_read_only: '任务为只读状态，无法切换会话',
  cwd_missing: '接力前的工作目录已不存在',
  resume_unsupported: '接力前的 CLI 无法恢复该会话',
  transcript_missing: '接力前的会话记录已不在磁盘上',
  session_claimed: '接力前的会话已被其他 Agent 占用',
  draft_pending: '请先发送或清空未发送的输入',
  cli_unavailable: '接力前的 CLI 当前不可用',
  start_failed: '接力前的会话启动失败，已恢复接力后的会话',
}

export const handoffReturnReasonText = (reason: HandoffReturnErrorReason | null): string =>
  reason ? HANDOFF_RETURN_REASON_TEXT[reason] : '暂时无法返回接力前的会话'

const readErrorCode = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null

/** Decodes `handoff_return.<reason>`; other failures keep their detail behind a localized prefix. */
export const formatHandoffReturnError = (error: unknown): string => {
  const reason = parseHandoffReturnError(readErrorCode(error))
  if (reason) return HANDOFF_RETURN_REASON_TEXT[reason]
  const detail = (error instanceof Error ? error.message : String(error ?? '')).trim()
  return detail ? `返回失败：${detail}` : '返回失败，请稍后重试'
}

export type ReturnAvailability =
  | { kind: 'available'; target: HandoffReturnTarget }
  | { kind: 'blocked'; reason: HandoffReturnBlock | null }

/** Eligibility only ever describes the node's latest entry; any other segment gets `null`. */
export const matchReturnEligibility = (
  segmentId: string,
  eligibility: HandoffReturnEligibility | null | undefined
): ReturnAvailability | null => {
  if (eligibility?.segment_id !== segmentId) return null
  return eligibility.available && eligibility.target
    ? { kind: 'available', target: eligibility.target }
    : { kind: 'blocked', reason: eligibility.reason }
}

/** Return state for the handoff the details panel shows, from the first history page. */
export const resolveHandoffReturn = (
  segmentId: string | null | undefined,
  page: Pick<SessionHistoryPage, 'entries' | 'return_eligibility'>
): ReturnAvailability => {
  if (!segmentId) return { kind: 'blocked', reason: 'not_linked' }
  const matched = matchReturnEligibility(segmentId, page.return_eligibility)
  if (matched) return matched
  const isLatest = page.entries[0]?.segment_id === segmentId
  return { kind: 'blocked', reason: isLatest ? 'not_linked' : 'not_latest' }
}

export const SESSION_KIND_LABEL: Record<ChatSessionSegmentKind, string> = {
  launch: '启动会话',
  handoff: '接力',
  clear: '清空会话',
  resume: '恢复会话',
  return: '返回上一会话',
  compact: '压缩上下文',
}

/** Badge tones used here; a subset of the `@/ui` BadgeTone so this module stays importable by Node tests. */
export type HistoryBadgeTone = 'neutral' | 'accent' | 'warning' | 'danger'

export interface HistoryBadge {
  key: string
  label: string
  tone: HistoryBadgeTone
  title?: string
}

const OUTCOME_BADGES: Record<HandoffLinkOutcome, Omit<HistoryBadge, 'key'>> = {
  switching: { label: '未确认', tone: 'warning', title: '新会话的启动结果尚未记录' },
  switched: { label: '已切换', tone: 'neutral' },
  failed: { label: '切换失败', tone: 'danger' },
}

const RETURN_BADGES: Record<HandoffReturnStatus, Omit<HistoryBadge, 'key'>> = {
  returned: { label: '已返回', tone: 'neutral', title: '之后已返回接力前的会话' },
  failed: { label: '返回失败', tone: 'danger', title: '上次返回未成功，可再次尝试' },
}

/** Handoffs recorded before linked history: shown as-is, never with a guessed predecessor. */
export const isLegacyHandoff = (entry: Pick<SessionHistoryEntry, 'kind' | 'handoff'>): boolean =>
  entry.kind === 'handoff' && entry.handoff === null

export const historyEntryBadges = (entry: SessionHistoryEntry, latest: boolean): HistoryBadge[] => {
  const badges: HistoryBadge[] = []
  if (latest) badges.push({ key: 'current', label: '当前', tone: 'accent' })
  if (isLegacyHandoff(entry)) {
    badges.push({
      key: 'legacy',
      label: '早期记录',
      tone: 'neutral',
      title: '0.8.13 之前的接力，未记录前序会话',
    })
  }
  const link = entry.handoff
  if (link) {
    badges.push({ key: 'outcome', ...OUTCOME_BADGES[link.outcome] })
    if (link.return_status) badges.push({ key: 'return', ...RETURN_BADGES[link.return_status] })
  }
  return badges
}

type PresetNames = readonly Pick<CommandPreset, 'id' | 'display_name'>[]

export const presetLabel = (presets: PresetNames, presetId: string): string =>
  presets.find((preset) => preset.id === presetId)?.display_name || presetId

export const sessionLabel = (sessionId: string): string => `会话 ${formatShortSessionId(sessionId)}`

/** How the entry relates to another session; recorded data only, never a guessed predecessor. */
export const historyEntryRelation = (
  entry: SessionHistoryEntry,
  presets: PresetNames
): string | null => {
  if (entry.kind === 'return') {
    const seq = entry.returned_from?.seq
    return seq == null ? null : `从 #${seq} 返回`
  }
  const link = entry.handoff
  if (!link) {
    // Legacy rows render from kind, presets and times only: their stored labels may embed a raw
    // custom startup command, so no other stored text is ever shown.
    return entry.kind === 'handoff' && entry.from_preset_id
      ? `由 ${presetLabel(presets, entry.from_preset_id)} 接力`
      : null
  }
  const parts = [link.previous_seq == null ? '接力自前序会话' : `接力自 #${link.previous_seq}`]
  const source = link.source
  if (source) {
    parts.push(source.custom_command ? '自定义指令' : presetLabel(presets, source.preset_id))
  }
  if (source?.model) parts.push(source.model)
  if (link.previous_session_id) parts.push(sessionLabel(link.previous_session_id))
  return parts.join(' · ')
}

export const historyEntryTime = (
  entry: Pick<SessionHistoryEntry, 'started_at' | 'ended_at'>,
  now = Date.now()
): { label: string; title: string } => {
  const started = formatReportTimestamp(entry.started_at, now)
  const ended = entry.ended_at == null ? null : formatReportTimestamp(entry.ended_at, now).absolute
  return {
    label: started.relative,
    title: ended ? `${started.absolute} – ${ended}` : `${started.absolute} 起`,
  }
}

export const appendHistoryEntries = (
  current: readonly SessionHistoryEntry[],
  older: readonly SessionHistoryEntry[]
): SessionHistoryEntry[] => {
  const seen = new Set(current.map((entry) => entry.segment_id))
  return [...current, ...older.filter((entry) => !seen.has(entry.segment_id))]
}

export type SessionSourceKind = 'handoff' | 'note' | 'terminal' | 'transcript' | 'previous'

export interface SessionSourceItem {
  key: string
  kind: SessionSourceKind
  label: string
  path: string
}

/** Kernel-validated locations, in reading order. Paths are shown as given, never composed. */
export const listSessionSources = (sources: SessionSources): SessionSourceItem[] => {
  const items: SessionSourceItem[] = []
  const add = (kind: SessionSourceKind, label: string, path: string | null | undefined) => {
    const key = `${kind}:${path}`
    if (path && !items.some((item) => item.key === key)) items.push({ key, kind, label, path })
  }
  add('handoff', '交接摘要', sources.handoff_file)
  add('note', '接力备注', sources.note_file)
  add('terminal', '终端记录', sources.terminal_file)
  for (const path of sources.transcripts) add('transcript', '会话记录', path)
  for (const path of sources.previous?.transcripts ?? []) add('previous', '前序会话记录', path)
  return items
}
