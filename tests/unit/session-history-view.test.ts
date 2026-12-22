import { describe, expect, it } from 'vitest'
import { segmentDividerTitle } from '../../src/renderer/src/components/chat/chat-segment-divider.ts'
import { SESSION_KIND_ICONS } from '../../src/renderer/src/components/session-kind-icons.ts'
import {
  appendHistoryEntries,
  formatHandoffReturnError,
  HANDOFF_RETURN_REASON_TEXT,
  handoffReturnReasonText,
  historyEntryBadges,
  historyEntryRelation,
  historyEntryTime,
  isLegacyHandoff,
  listSessionSources,
  matchReturnEligibility,
  resolveHandoffReturn,
  SESSION_KIND_LABEL,
} from '../../src/renderer/src/session-history-view.ts'
import type { ChatSessionSegmentKind } from '../../src/shared/chat-types.ts'
import {
  HANDOFF_RETURN_BLOCKS,
  type HandoffReturnEligibility,
  type SessionHandoffLink,
  type SessionHistoryEntry,
} from '../../src/shared/session-history.ts'

const KINDS: ChatSessionSegmentKind[] = [
  'launch',
  'handoff',
  'clear',
  'resume',
  'return',
  'compact',
]
const presets = [
  { id: 'claude', display_name: 'Claude Code' },
  { id: 'codex', display_name: 'Codex' },
]

const entry = (seq: number, patch: Partial<SessionHistoryEntry> = {}): SessionHistoryEntry => ({
  segment_id: `seg-${seq}`,
  seq,
  kind: 'launch',
  preset_id: 'claude',
  base_preset_id: null,
  session_id: `session-${seq}-aaaaaaaa`,
  cwd: '/work',
  from_preset_id: null,
  note: null,
  started_at: 1_000,
  ended_at: null,
  handoff: null,
  returned_from: null,
  ...patch,
})

const link = (patch: Partial<SessionHandoffLink> = {}): SessionHandoffLink => ({
  previous_segment_id: 'seg-4',
  previous_seq: 4,
  previous_session_id: 'prior-1234567890',
  outcome: 'switched',
  return_status: null,
  returned_segment_id: null,
  has_brief: true,
  source: {
    preset_id: 'claude',
    model: 'opus',
    mode: 'default',
    cwd: '/work',
    custom_command: false,
  },
  ...patch,
})

const target = { segment_id: 'seg-4', seq: 4, session_id: 'prior', preset_id: 'claude', cwd: '/w' }
const eligibility = (patch: Partial<HandoffReturnEligibility> = {}): HandoffReturnEligibility => ({
  segment_id: 'seg-5',
  available: true,
  reason: null,
  target,
  ...patch,
})

describe('handoff return reasons', () => {
  it('localizes every block and start_failed instead of the English kernel fallback', () => {
    const reasons = [...HANDOFF_RETURN_BLOCKS, 'start_failed'] as const
    expect(Object.keys(HANDOFF_RETURN_REASON_TEXT).sort()).toEqual([...reasons].sort())
    for (const reason of reasons) {
      const text = HANDOFF_RETURN_REASON_TEXT[reason]
      expect(text, reason).toMatch(/[\u4e00-\u9fff]/)
      expect(text, reason).not.toMatch(/\b(?:the|is|was|session|first)\b/i)
    }
    expect(HANDOFF_RETURN_REASON_TEXT.start_failed).toContain('已恢复接力后的会话')
    expect(handoffReturnReasonText(null)).toMatch(/[\u4e00-\u9fff]/)
  })

  it('decodes handoff_return codes and never surfaces their English message', () => {
    const blocked = Object.assign(new Error('Send or clear the unsent input first.'), {
      code: 'handoff_return.draft_pending',
    })
    expect(formatHandoffReturnError(blocked)).toBe('请先发送或清空未发送的输入')
    const failed = { code: 'handoff_return.start_failed', message: 'spawn ENOENT' }
    expect(formatHandoffReturnError(failed)).toBe(HANDOFF_RETURN_REASON_TEXT.start_failed)
  })

  it('keeps a localized prefix for unknown codes and uncoded failures', () => {
    const unknown = Object.assign(new Error('weird'), { code: 'handoff_return.bogus' })
    expect(formatHandoffReturnError(unknown)).toBe('返回失败：weird')
    expect(formatHandoffReturnError(new Error('  '))).toBe('返回失败，请稍后重试')
    expect(formatHandoffReturnError(undefined)).toBe('返回失败，请稍后重试')
  })
})

describe('return eligibility', () => {
  it('applies only to the matching latest segment', () => {
    expect(matchReturnEligibility('seg-5', eligibility())).toEqual({ kind: 'available', target })
    expect(matchReturnEligibility('seg-4', eligibility())).toBeNull()
    expect(matchReturnEligibility('seg-5', null)).toBeNull()
    expect(
      matchReturnEligibility('seg-5', eligibility({ available: false, reason: 'draft_pending' }))
    ).toEqual({ kind: 'blocked', reason: 'draft_pending' })
    expect(matchReturnEligibility('seg-5', eligibility({ target: null }))).toEqual({
      kind: 'blocked',
      reason: null,
    })
  })

  it('explains why the details panel handoff cannot return', () => {
    const latest = { entries: [entry(5)], return_eligibility: eligibility() }
    expect(resolveHandoffReturn('seg-5', latest)).toEqual({ kind: 'available', target })
    expect(resolveHandoffReturn('seg-3', latest)).toEqual({ kind: 'blocked', reason: 'not_latest' })
    const unlinked = { entries: [entry(5)], return_eligibility: null }
    expect(resolveHandoffReturn('seg-5', unlinked)).toEqual({
      kind: 'blocked',
      reason: 'not_linked',
    })
    expect(resolveHandoffReturn(null, latest)).toEqual({ kind: 'blocked', reason: 'not_linked' })
    expect(resolveHandoffReturn('seg-5', { entries: [] })).toEqual({
      kind: 'blocked',
      reason: 'not_latest',
    })
  })
})

describe('history entry presentation', () => {
  it('gives every segment kind its own label and icon', () => {
    expect(new Set(KINDS.map((kind) => SESSION_KIND_LABEL[kind])).size).toBe(KINDS.length)
    expect(new Set(KINDS.map((kind) => SESSION_KIND_ICONS[kind])).size).toBe(KINDS.length)
  })

  it('marks the current entry, link outcome and return state', () => {
    const labels = (item: SessionHistoryEntry, latest = false) =>
      historyEntryBadges(item, latest).map((badge) => badge.label)
    expect(labels(entry(1), true)).toEqual(['当前'])
    expect(labels(entry(2, { kind: 'handoff', handoff: link() }))).toEqual(['已切换'])
    expect(labels(entry(2, { kind: 'handoff', handoff: link({ outcome: 'switching' }) }))).toEqual([
      '未确认',
    ])
    expect(labels(entry(2, { kind: 'handoff', handoff: link({ outcome: 'failed' }) }))).toEqual([
      '切换失败',
    ])
    const returned = entry(2, { kind: 'handoff', handoff: link({ return_status: 'returned' }) })
    expect(labels(returned)).toEqual(['已切换', '已返回'])
    const retry = entry(2, { kind: 'handoff', handoff: link({ return_status: 'failed' }) })
    expect(historyEntryBadges(retry, false).at(-1)).toMatchObject({
      label: '返回失败',
      tone: 'danger',
    })
  })

  it('shows legacy handoffs as early records without a guessed predecessor or stored text', () => {
    // Legacy labels may embed a raw custom startup command; nothing but kind/presets/times shows.
    const leaked = 'API_KEY=sk-fixture my-wrapper --flag → Claude Code'
    const legacy = entry(3, { kind: 'handoff', from_preset_id: 'codex', note: leaked })
    expect(isLegacyHandoff(legacy)).toBe(true)
    expect(isLegacyHandoff(entry(3))).toBe(false)
    expect(historyEntryBadges(legacy, false).map((badge) => badge.label)).toEqual(['早期记录'])
    expect(historyEntryRelation(legacy, presets)).toBe('由 Codex 接力')
    expect(historyEntryRelation({ ...legacy, from_preset_id: null }, presets)).toBeNull()
    expect(historyEntryRelation({ ...legacy, kind: 'resume' }, presets)).toBeNull()
    const rendered = [
      historyEntryRelation(legacy, presets),
      ...historyEntryBadges(legacy, true).flatMap((badge) => [badge.label, badge.title]),
    ].join('\n')
    expect(rendered).not.toContain('sk-fixture')
    expect(rendered).not.toContain('my-wrapper')
    expect(rendered).not.toContain('#')
  })

  it('describes recorded predecessors and returns', () => {
    const linked = entry(5, { kind: 'handoff', preset_id: 'codex', handoff: link() })
    expect(historyEntryRelation(linked, presets)).toBe(
      '接力自 #4 · Claude Code · opus · 会话 prior-12'
    )
    const custom = link({
      previous_seq: null,
      previous_session_id: null,
      source: {
        preset_id: 'claude',
        model: null,
        mode: 'default',
        cwd: '/w',
        custom_command: true,
      },
    })
    expect(historyEntryRelation({ ...linked, handoff: custom }, presets)).toBe(
      '接力自前序会话 · 自定义指令'
    )
    const back = entry(6, { kind: 'return', returned_from: { segment_id: 'seg-5', seq: 5 } })
    expect(historyEntryRelation(back, presets)).toBe('从 #5 返回')
    expect(historyEntryRelation({ ...back, returned_from: null }, presets)).toBeNull()
    expect(historyEntryRelation(entry(1), presets)).toBeNull()
  })

  it('formats start time with an exact range tooltip', () => {
    const now = new Date(2026, 11, 22, 12, 0, 0).getTime()
    const open = historyEntryTime({ started_at: now - 5 * 60_000, ended_at: null }, now)
    expect(open.label).toBe('5 分钟前')
    expect(open.title).toMatch(/^2026-12-22 11:55:00 起$/)
    const closed = historyEntryTime({ started_at: now - 120_000, ended_at: now }, now)
    expect(closed.title).toBe('2026-12-22 11:58:00 – 2026-12-22 12:00:00')
  })
})

describe('history paging and sources', () => {
  it('appends older pages once per segment in keyset order', () => {
    const first = [entry(9), entry(8)]
    const merged = appendHistoryEntries(first, [entry(8), entry(7), entry(6)])
    expect(merged.map((item) => item.seq)).toEqual([9, 8, 7, 6])
  })

  it('lists kernel-validated locations as given, without composing paths', () => {
    const items = listSessionSources({
      segment_id: 'seg-5',
      handoff_file: '/store/handoffs/n-1/handoff.md',
      note_file: null,
      terminal_file: '/store/logs/n-1.log',
      transcripts: ['/home/.claude/a.jsonl', '/home/.claude/a.jsonl'],
      previous: { segment_id: 'seg-4', transcripts: ['/home/.claude/b.jsonl'] },
    })
    expect(items.map(({ kind, label, path }) => [kind, label, path])).toEqual([
      ['handoff', '交接摘要', '/store/handoffs/n-1/handoff.md'],
      ['terminal', '终端记录', '/store/logs/n-1.log'],
      ['transcript', '会话记录', '/home/.claude/a.jsonl'],
      ['previous', '前序会话记录', '/home/.claude/b.jsonl'],
    ])
    expect(
      listSessionSources({
        segment_id: 's',
        handoff_file: null,
        note_file: null,
        terminal_file: null,
        transcripts: [],
        previous: null,
      })
    ).toEqual([])
  })
})

describe('return chat divider', () => {
  it('names the session it left and the one it returned to', () => {
    expect(
      segmentDividerTitle({ kind: 'return', preset_id: 'claude', from_preset_id: 'codex' })
    ).toBe('已返回接力前的会话 · codex → claude')
    expect(segmentDividerTitle({ kind: 'return', preset_id: 'claude' })).toBe(
      '已返回接力前的会话 · claude'
    )
    expect(segmentDividerTitle({ kind: 'return' })).toBe('已返回接力前的会话')
  })
})
