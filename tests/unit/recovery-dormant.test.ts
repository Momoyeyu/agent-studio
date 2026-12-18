import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  countRecoveryStatus,
  formatRecoveryStatusSummary,
  formatRecoverySuccessSummary,
  getRecoveryProgress,
  isRecoverySuccessStatus,
  resolveRecoveryBannerKind,
  selectRecoveryDetailEntries,
  shouldAutoDismissRecovery,
} from '../../src/shared/recovery-types.ts'
import type { RecoveryEntry, RecoveryItemState, RecoveryStatus } from '../../src/shared/types.ts'

const makeEntry = (id: string, state: RecoveryItemState): RecoveryEntry => ({
  node_id: id,
  task_id: 'task-1',
  project_id: 'project-1',
  node_name: id,
  source: 'shutdown',
  was_status: 'idle',
  needs_continue: false,
  had_interaction: false,
  session_id: null,
  priority: 0,
  state,
  error: null,
  captured_at: 1000,
  continued_at: null,
  updated_at: 1000,
})

const makeStatus = (overrides: Partial<RecoveryStatus> = {}): RecoveryStatus => ({
  phase: 'completed',
  source: 'shutdown',
  total: 7,
  restored: 0,
  dormant: 0,
  continue_targets: 0,
  continued: 0,
  failed: 0,
  skipped: 0,
  started_at: 1000,
  finished_at: 2000,
  items: [],
  ...overrides,
})

describe('recovery dormant status helpers', () => {
  it('hides the banner and skips auto-dismiss when every recovered node is dormant', () => {
    const allDormant = makeStatus({
      total: 7,
      dormant: 7,
      items: Array.from({ length: 7 }, (_, i) => makeEntry(`n-${i}`, 'dormant')),
    })
    expect(isRecoverySuccessStatus(allDormant)).toBe(false)
    expect(resolveRecoveryBannerKind(allDormant)).toBe('hidden')
    expect(resolveRecoveryBannerKind(allDormant, 1000)).toBe('hidden')
    expect(shouldAutoDismissRecovery(allDormant)).toBe(false)
    expect(resolveRecoveryBannerKind({ ...allDormant, started_at: null })).toBe('hidden')
    expect(shouldAutoDismissRecovery({ ...allDormant, started_at: null })).toBe(false)

    const mixed = makeStatus({ total: 7, restored: 1, dormant: 6 })
    expect(isRecoverySuccessStatus(mixed)).toBe(true)
    expect(resolveRecoveryBannerKind(mixed)).toBe('success')
    expect(resolveRecoveryBannerKind(mixed, 1000)).toBe('hidden')
    expect(shouldAutoDismissRecovery(mixed)).toBe(true)
    expect(shouldAutoDismissRecovery({ ...mixed, started_at: null })).toBe(false)
  })

  it('keeps dormant out of failure/cancel success classification and restored counts', () => {
    const cancelled = makeStatus({
      phase: 'cancelled',
      total: 7,
      restored: 1,
      dormant: 4,
      failed: 0,
    })
    expect(resolveRecoveryBannerKind(cancelled)).toBe('failed')
    expect(isRecoverySuccessStatus(cancelled)).toBe(false)
    expect(shouldAutoDismissRecovery(cancelled)).toBe(false)

    const failed = makeStatus({ total: 7, restored: 1, dormant: 4, failed: 1 })
    expect(resolveRecoveryBannerKind(failed)).toBe('failed')
    expect(isRecoverySuccessStatus(failed)).toBe(false)

    const mixedEntries = [
      { ...makeEntry('a', 'restored'), needs_continue: true },
      makeEntry('b', 'dormant'),
      makeEntry('c', 'failed'),
      { ...makeEntry('d', 'dormant'), needs_continue: true },
      makeEntry('e', 'skipped'),
      { ...makeEntry('f', 'skipped'), needs_continue: true },
    ]
    expect(countRecoveryStatus(mixedEntries)).toEqual({
      restored: 1,
      dormant: 2,
      continue_targets: 1,
      continued: 0,
      failed: 1,
      skipped: 2,
    })
    expect(selectRecoveryDetailEntries([...mixedEntries, makeEntry('g', 'dormant')])).toEqual([
      makeEntry('c', 'failed'),
    ])

    expect(isRecoverySuccessStatus(null)).toBe(false)
    expect(isRecoverySuccessStatus({ ...makeStatus({ restored: 1 }), failed: 1 })).toBe(false)
    expect(resolveRecoveryBannerKind(null)).toBe('hidden')
    expect(resolveRecoveryBannerKind(undefined)).toBe('hidden')
    expect(resolveRecoveryBannerKind(makeStatus({ phase: 'idle' }))).toBe('hidden')
    expect(resolveRecoveryBannerKind(makeStatus({ total: 0 }))).toBe('hidden')
    expect(resolveRecoveryBannerKind(makeStatus({ skipped: 7 }))).toBe('hidden')
    expect(shouldAutoDismissRecovery(makeStatus({ skipped: 7 }))).toBe(false)
    expect(resolveRecoveryBannerKind(makeStatus({ restored: 1 }), 999)).toBe('success')
  })

  it('formats restored and dormant success summaries with continue details preserved', () => {
    expect(
      formatRecoverySuccessSummary({
        restored: 1,
        continued: 0,
        continue_targets: 0,
        dormant: 6,
      })
    ).toBe('已恢复 1 个 Agent，6 个休眠中')
    expect(
      formatRecoverySuccessSummary({
        restored: 2,
        continued: 1,
        continue_targets: 1,
        dormant: 6,
      })
    ).toBe('已恢复 2 个 Agent，其中 1 个已自动发送 continue 续跑，6 个休眠中')
    expect(
      formatRecoverySuccessSummary({
        restored: 1,
        continued: 0,
        continue_targets: 0,
        dormant: 0,
      })
    ).toBe('已恢复 1 个 Agent')
    expect(
      formatRecoverySuccessSummary({
        restored: 1,
        continued: 1,
        continue_targets: 1,
        dormant: 0,
      })
    ).toBe('已恢复 1 个 Agent，其中 1 个已自动发送 continue 续跑')
  })

  it('never selects dormant entries into recovery details', () => {
    const dormant = Array.from({ length: 7 }, (_, i) => makeEntry(`dormant-${i}`, 'dormant'))
    expect(selectRecoveryDetailEntries(dormant)).toEqual([])
    expect(
      selectRecoveryDetailEntries([
        ...dormant,
        makeEntry('failed', 'failed'),
        makeEntry('cancelled', 'cancelled'),
      ]).map((entry) => entry.node_id)
    ).toEqual(['failed'])
    expect(
      selectRecoveryDetailEntries([
        ...dormant,
        makeEntry('skipped', 'skipped'),
        makeEntry('cancelled', 'cancelled'),
      ]).map((entry) => entry.node_id)
    ).toEqual(['skipped', 'cancelled'])
    expect(
      selectRecoveryDetailEntries([
        makeEntry('restored', 'restored'),
        makeEntry('dormant', 'dormant'),
      ])
    ).toEqual([])
  })

  it('counts dormant entries toward running progress up to 100%', () => {
    expect(
      getRecoveryProgress({
        total: 7,
        restored: 1,
        continued: 0,
        continue_targets: 0,
        dormant: 6,
      })
    ).toEqual({ totalSteps: 7, doneSteps: 7, progressPct: 100 })
    expect(
      getRecoveryProgress({
        total: 7,
        restored: 0,
        continued: 0,
        continue_targets: 0,
        dormant: 7,
      })
    ).toEqual({ totalSteps: 7, doneSteps: 7, progressPct: 100 })
    expect(
      getRecoveryProgress({
        total: 7,
        restored: 2,
        continued: 1,
        continue_targets: 1,
        dormant: 5,
      })
    ).toEqual({ totalSteps: 8, doneSteps: 8, progressPct: 100 })
    expect(
      getRecoveryProgress({
        total: 7,
        restored: 1,
        continued: 0,
        continue_targets: 0,
        dormant: 5,
      })
    ).toEqual({ totalSteps: 7, doneSteps: 6, progressPct: 86 })
    expect(resolveRecoveryBannerKind(makeStatus({ phase: 'running', total: 7, dormant: 7 }))).toBe(
      'running'
    )
  })

  it('appends the dormant count to the RecoverySection summary', () => {
    expect(formatRecoveryStatusSummary(makeStatus({ total: 7, dormant: 7 }))).toBe(
      '共 7 个会话 · 已启动 0 · 已续跑 0 · 休眠 7'
    )
    expect(
      formatRecoveryStatusSummary(
        makeStatus({ total: 7, restored: 1, dormant: 4, failed: 1, skipped: 1 })
      )
    ).toBe('共 7 个会话 · 已启动 1 · 已续跑 0 · 失败 1 · 已跳过 1 · 休眠 4')
    expect(formatRecoveryStatusSummary(makeStatus({ total: 2, restored: 2 }))).toBe(
      '共 2 个会话 · 已启动 2 · 已续跑 0'
    )
    expect(formatRecoveryStatusSummary(null)).toBe('本次启动没有需要恢复的 Agent 会话。')
    expect(formatRecoveryStatusSummary(undefined)).toBe('本次启动没有需要恢复的 Agent 会话。')
  })
})

describe('RecoveryBanner / RecoverySection dormant wiring', () => {
  const readRenderer = (relativePath: string): string =>
    readFileSync(join(import.meta.dirname, '../../src/renderer/src', relativePath), 'utf8')

  it('wires the dormant-aware helpers and label into the recovery UI', () => {
    const banner = readRenderer('components/RecoveryBanner.tsx')
    expect(banner).toContain("dormant: '休眠'")
    expect(banner).toContain(
      'const bannerKind = resolveRecoveryBannerKind(recoveryStatus, autoDismissedRun)'
    )
    expect(banner).toContain('const autoDismiss = shouldAutoDismissRecovery(recoveryStatus)')
    expect(banner).toContain('if (!autoDismiss || startedAt === null) return')
    expect(banner).toContain('const { progressPct } = getRecoveryProgress(status)')
    expect(banner).toContain('const summary = formatRecoverySuccessSummary(status)')
    expect(banner).toContain('selectRecoveryDetailEntries(status.items)')
    expect(banner).not.toContain('isSuccess')
    const section = readRenderer('components/settings/RecoverySection.tsx')
    expect(section).toContain('const summary = formatRecoveryStatusSummary(recoveryStatus)')
    expect(section).toContain('description={summary}')
  })
})
