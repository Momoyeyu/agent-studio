import { describe, expect, it } from 'vitest'
import {
  buildProjectAttentionMap,
  buildTaskAttentionMap,
  formatBadgeCount,
  formatCompactNodeStatusLabel,
  formatNodeStatusLabel,
  formatProjectAttentionTooltip,
  isAbnormalNodeExit,
  resolveAggregateStatus,
  resolveNodeDotStatus,
  summarizeProjectAttention,
  summarizeTaskAttention,
} from '../../src/renderer/src/workspace-badges.ts'
import type { AgentNode, NodeInteractionState, Project, Task } from '../../src/shared/types.ts'

const node = (id: string, taskId: string, overrides: Partial<AgentNode> = {}): AgentNode =>
  ({ id, task_id: taskId, status: 'running', exit_code: null, ...overrides }) as AgentNode

const counts = (overrides: Partial<Parameters<typeof resolveAggregateStatus>[0]> = {}) => ({
  escalated: 0,
  interaction: 0,
  exited: 0,
  running: 0,
  idle: 0,
  offline: 0,
  ...overrides,
})

describe('workspace-badges', () => {
  it('treats 0, 129, 143, null and undefined exit codes as normal and others as abnormal', () => {
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 0 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 129 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 143 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: null })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: undefined })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'running', exit_code: 1 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 1 })).toBe(true)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: -1 })).toBe(true)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 137 })).toBe(true)
  })

  it('maps dormant and explicitly stopped normal exits to gray, and abnormal exits to red', () => {
    for (const code of [0, 129, 143, null]) {
      const offline = { status: 'exited' as const, exit_code: code, user_stopped: 1 }
      expect(resolveNodeDotStatus(offline)).toBe('stopped')
      expect(formatNodeStatusLabel(offline)).toBe('已停止')
      expect(formatCompactNodeStatusLabel(offline)).toBe('已停止')

      const dormant = { status: 'exited' as const, exit_code: code, user_stopped: 0 }
      expect(resolveNodeDotStatus(dormant)).toBe('stopped')
      expect(formatNodeStatusLabel(dormant)).toBe('已停止')
      expect(formatCompactNodeStatusLabel(dormant)).toBe('已停止')
    }
    const crashed = { status: 'exited' as const, exit_code: 1 }
    expect(resolveNodeDotStatus(crashed)).toBe('exited')
    expect(formatNodeStatusLabel(crashed)).toBe('异常退出（退出码 1）')
    expect(formatCompactNodeStatusLabel(crashed)).toBe('异常')
    expect(formatNodeStatusLabel({ status: 'exited', exit_code: 137 })).toBe(
      '异常退出（退出码 137）'
    )
    expect(resolveNodeDotStatus({ status: 'idle', exit_code: null })).toBe('idle')
    expect(formatCompactNodeStatusLabel({ status: 'idle', exit_code: null })).toBe('空闲')
    expect(formatCompactNodeStatusLabel({ status: 'running' })).toBe('运行中')
    expect(formatCompactNodeStatusLabel({ status: 'starting' })).toBe('启动中')
    expect(formatCompactNodeStatusLabel({ status: 'stopped', session_issue: 'spawn_fault' })).toBe(
      '异常'
    )
  })

  it('counts explicit stops and dormant clean exits as offline rather than idle or exited alerts', () => {
    const summary = summarizeTaskAttention(
      [
        node('n0', 't1', { status: 'exited', exit_code: 0, user_stopped: 1 }),
        node('n129', 't1', { status: 'exited', exit_code: 129, user_stopped: 1 }),
        node('n143', 't1', { status: 'exited', exit_code: 143, user_stopped: 1 }),
        node('nn', 't1', { status: 'exited', exit_code: null, user_stopped: 1 }),
      ],
      {},
      0
    )
    expect(summary.exited).toBe(0)
    expect(summary.offline).toBe(4)
    expect(resolveAggregateStatus(summary)).toBe('stopped')
    const project = summarizeProjectAttention([summary])
    expect(project.status).toBe('stopped')
    expect(project.exitedTasks).toBe(0)
    expect(formatProjectAttentionTooltip('Studio', project)).toBe('Studio（全部离线）')

    const dormantSummary = summarizeTaskAttention(
      [
        node('d0', 't1', { status: 'exited', exit_code: 0, user_stopped: 0 }),
        node('d1', 't1', { status: 'stopped', user_stopped: 0 }),
      ],
      {},
      0
    )
    expect(dormantSummary.exited).toBe(0)
    expect(dormantSummary.idle).toBe(0)
    expect(dormantSummary.offline).toBe(2)
    expect(resolveAggregateStatus(dormantSummary)).toBe('stopped')

    const crashed = summarizeTaskAttention(
      [node('n1', 't1', { status: 'exited', exit_code: 1 })],
      {},
      0
    )
    expect(crashed.exited).toBe(1)
    expect(crashed.offline).toBe(0)
    expect(resolveAggregateStatus(crashed)).toBe('exited')
  })

  it('maps all-idle to green, working to blue, any exited to red, all-offline to gray', () => {
    expect(resolveAggregateStatus(counts({ idle: 4 }))).toBe('idle')
    expect(resolveAggregateStatus(counts({ idle: 3, offline: 2 }))).toBe('idle')
    expect(resolveAggregateStatus(counts({ running: 1, idle: 3 }))).toBe('running')
    expect(resolveAggregateStatus(counts({ interaction: 1, idle: 2 }))).toBe('running')
    expect(resolveAggregateStatus(counts({ exited: 1, running: 2, idle: 2 }))).toBe('exited')
    expect(resolveAggregateStatus(counts({ escalated: 1, exited: 1, running: 2 }))).toBe('exited')
    expect(resolveAggregateStatus(counts({ escalated: 1, running: 2 }))).toBe('escalated')
    expect(resolveAggregateStatus(counts({ offline: 3 }))).toBe('stopped')
    expect(resolveAggregateStatus(counts())).toBeNull()
  })

  it('does not count idle nodes as running in task summaries', () => {
    const summary = summarizeTaskAttention(
      [node('n1', 't1', { status: 'idle' }), node('n2', 't1', { status: 'idle' })],
      {},
      0
    )
    expect(summary.running).toBe(0)
    expect(summary.idle).toBe(2)
    expect(resolveAggregateStatus(summary)).toBe('idle')
  })

  it('aggregates project status from task statuses without turning unread reports blue', () => {
    const idleTask = { ...counts({ idle: 2 }), unread: 4 }
    expect(summarizeProjectAttention([idleTask]).status).toBe('idle')

    const busyTask = { ...counts({ running: 1, idle: 1 }), unread: 0 }
    const project = summarizeProjectAttention([
      idleTask,
      { ...counts({ exited: 1, offline: 1 }), unread: 0 },
      busyTask,
    ])
    expect(project.status).toBe('exited')
    expect(project.exitedTasks).toBe(1)
    expect(formatProjectAttentionTooltip('Studio', project)).toBe(
      'Studio（1 个任务有节点出错，4 条未读汇报）'
    )

    const offlineProject = summarizeProjectAttention([{ ...counts({ offline: 2 }), unread: 1 }])
    expect(offlineProject.status).toBe('stopped')
    expect(formatProjectAttentionTooltip('Studio', offlineProject)).toBe(
      'Studio（全部离线，1 条未读汇报）'
    )
    expect(summarizeProjectAttention([]).status).toBeNull()
  })

  it('aggregates tasks and projects from store nodes, interactions, and unread reports', () => {
    const projects = [
      { id: 'p1', name: 'P1' },
      { id: 'p2', name: 'P2' },
    ] as Project[]
    const tasks = [
      { id: 't1', project_id: 'p1' },
      { id: 't2', project_id: 'p1' },
      { id: 't3', project_id: 'p2' },
    ] as Task[]
    const nodes = [
      node('n1', 't1', { status: 'exited', exit_code: 2 }),
      node('n2', 't2', { status: 'idle' }),
      node('n3', 't3', { status: 'idle' }),
    ]
    const interactions: Record<string, NodeInteractionState> = {
      n2: { node_id: 'n2', escalated_to_user: false, label: 'Prompt' } as NodeInteractionState,
    }
    const byTask = buildTaskAttentionMap(tasks, nodes, interactions, { t3: 120 })
    expect(resolveAggregateStatus(byTask.get('t1')!)).toBe('exited')
    expect(resolveAggregateStatus(byTask.get('t2')!)).toBe('running')
    expect(resolveAggregateStatus(byTask.get('t3')!)).toBe('idle')
    expect(formatBadgeCount(byTask.get('t3')!.unread)).toBe('99+')

    const byProject = buildProjectAttentionMap(projects, tasks, byTask)
    expect(byProject.get('p1')?.status).toBe('exited')
    expect(byProject.get('p2')?.status).toBe('idle')
  })
})
