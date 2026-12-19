import { describe, expect, it } from 'vitest'
import {
  formatNotificationBatch,
  type NotificationBatchItem,
  pickNotificationTarget,
} from '../../src/shared/notification-batch.ts'
import { computeBadgePresentation } from '../../src/shared/notifications/badge-presentation.ts'

const T0 = 1_800_000_000_000

const batchItem = (
  nodeId: string,
  kind: 'decision' | 'report' = 'decision'
): NotificationBatchItem => ({
  kind,
  project_id: 'p1',
  task_id: 't1',
  node_id: nodeId,
  task_name: '重构工作台',
  node_name: nodeId,
  summary: kind === 'report' ? 'Wave 2 门禁全绿' : '允许写入 src/kernel/index.ts？'.repeat(6),
  at: T0,
})

describe('notification batch formatting and target selection', () => {
  it('formats single and coalesced batches with truncated summaries', () => {
    const single = formatNotificationBatch([batchItem('Worker-1')])
    expect(single.title).toBe('需要你的决策')
    expect(single.body.startsWith('重构工作台 · Worker-1\n')).toBe(true)
    expect(single.body.split('\n')[1]?.length).toBeLessThanOrEqual(81)
    expect(single.body.endsWith('…')).toBe(true)

    const multi = formatNotificationBatch([
      batchItem('A'),
      batchItem('B'),
      batchItem('C', 'report'),
    ])
    expect(multi.title).toBe('2 个 Agent 需要你决策')
    expect(multi.body.split('\n')).toHaveLength(3)
    expect(multi.body.endsWith('等 3 个 Agent 待处理')).toBe(true)

    const reports = formatNotificationBatch([batchItem('A', 'report'), batchItem('B', 'report')])
    expect(reports.title).toBe('2 个 Agent 发来关键汇报')
  })

  it('picks the newest decision still needing attention, falling back to the last item', () => {
    const items = [batchItem('A'), batchItem('B'), batchItem('C', 'report')]
    expect(pickNotificationTarget(items, (id) => id === 'A')?.node_id).toBe('A')
    expect(pickNotificationTarget(items, () => false)?.node_id).toBe('C')
  })
})

describe('badge presentation across platforms', () => {
  it('tracks macOS dock badge, bounce only on unfocused 0 -> N, and 99+ cap', () => {
    const first = computeBadgePresentation(0, {
      platform: 'darwin',
      dockBadgeEnabled: true,
      count: 3,
      unfocused: true,
      hasNewAttention: true,
    })
    expect(first).toMatchObject({
      badgeCount: 3,
      badgeText: '3',
      bounce: true,
      title: '(3) Agent Studio',
    })

    const focused = computeBadgePresentation(3, {
      platform: 'darwin',
      dockBadgeEnabled: true,
      count: 4,
      unfocused: false,
      hasNewAttention: true,
    })
    expect(focused).toMatchObject({ badgeCount: 4, badgeText: '4', bounce: false })

    const capped = computeBadgePresentation(4, {
      platform: 'darwin',
      dockBadgeEnabled: true,
      count: 120,
      unfocused: true,
      hasNewAttention: true,
    })
    expect(capped).toMatchObject({ badgeCount: 0, badgeText: '99+', title: '(99+) Agent Studio' })
  })

  it('flashes Windows taskbar when unfocused and stops on focus, clear, or disable', () => {
    const base = { platform: 'win32' as const, dockBadgeEnabled: true }
    expect(
      computeBadgePresentation(0, { ...base, count: 1, unfocused: true, hasNewAttention: true })
        .flash
    ).toBe(true)
    expect(
      computeBadgePresentation(1, { ...base, count: 1, unfocused: false, hasNewAttention: false })
        .flash
    ).toBe(false)
    expect(
      computeBadgePresentation(1, { ...base, count: 0, unfocused: true, hasNewAttention: false })
    ).toMatchObject({ flash: false, title: 'Agent Studio' })
    expect(
      computeBadgePresentation(2, {
        ...base,
        dockBadgeEnabled: false,
        count: 2,
        unfocused: true,
        hasNewAttention: false,
      })
    ).toMatchObject({ badgeCount: 0, flash: false, title: 'Agent Studio' })
  })
})
