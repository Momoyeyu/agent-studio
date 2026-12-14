import { describe, expect, it } from 'vitest'
import {
  buildProjectAttentionMap,
  buildTaskAttentionMap,
  formatBadgeCount,
  formatProjectAttentionTooltip,
  getTaskStatusSlot,
  isAbnormalNodeExit,
  summarizeProjectAttention,
} from '../../src/renderer/src/workspace-badges.ts'
import type { AgentNode, NodeInteractionState, Project, Task } from '../../src/shared/types.ts'

const node = (id: string, taskId: string, overrides: Partial<AgentNode> = {}): AgentNode =>
  ({ id, task_id: taskId, status: 'running', exit_code: null, ...overrides }) as AgentNode

describe('workspace-badges', () => {
  it('treats only non-zero, non-143 exited codes as abnormal exits', () => {
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 0 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: null })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 143 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'running', exit_code: 1 })).toBe(false)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 1 })).toBe(true)
    expect(isAbnormalNodeExit({ status: 'exited', exit_code: 137 })).toBe(true)
  })

  it('prioritizes P0 escalated > P1 interaction > P2 exited > running', () => {
    expect(
      getTaskStatusSlot({ escalated: 1, interaction: 2, exited: 1, unread: 5, running: 3 })
    ).toBe('escalated')
    expect(
      getTaskStatusSlot({ escalated: 0, interaction: 1, exited: 2, unread: 5, running: 3 })
    ).toBe('interaction')
    expect(
      getTaskStatusSlot({ escalated: 0, interaction: 0, exited: 1, unread: 5, running: 3 })
    ).toBe('exited')
    expect(
      getTaskStatusSlot({ escalated: 0, interaction: 0, exited: 0, unread: 5, running: 1 })
    ).toBe('running')
    expect(
      getTaskStatusSlot({ escalated: 0, interaction: 0, exited: 0, unread: 5, running: 0 })
    ).toBeNull()
  })

  it('prioritizes project dot P0 warning > P2 exited > P3 accent', () => {
    const base = { escalated: 0, interaction: 0, exited: 0, unread: 0, running: 1 }
    expect(summarizeProjectAttention([{ ...base, unread: 4 }]).tone).toBe('accent')
    expect(
      summarizeProjectAttention([
        { ...base, unread: 4 },
        { ...base, exited: 1 },
      ]).tone
    ).toBe('exited')
    const top = summarizeProjectAttention([
      { ...base, unread: 4 },
      { ...base, exited: 1 },
      { ...base, escalated: 2 },
    ])
    expect(top.tone).toBe('warning')
    expect(top.escalatedTasks).toBe(1)
    expect(formatProjectAttentionTooltip('Studio', top)).toBe(
      'Studio（1 个任务需决策，1 个任务有节点异常退出，4 条未读汇报）'
    )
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
      node('n2', 't2'),
      node('n3', 't3'),
    ]
    const interactions: Record<string, NodeInteractionState> = {
      n2: { node_id: 'n2', escalated_to_user: false, label: 'Prompt' } as NodeInteractionState,
    }
    const byTask = buildTaskAttentionMap(tasks, nodes, interactions, { t3: 120 })
    expect(byTask.get('t1')?.exited).toBe(1)
    expect(getTaskStatusSlot(byTask.get('t2')!)).toBe('interaction')
    expect(formatBadgeCount(byTask.get('t3')!.unread)).toBe('99+')

    const byProject = buildProjectAttentionMap(projects, tasks, byTask)
    expect(byProject.get('p1')?.tone).toBe('exited')
    expect(byProject.get('p2')?.tone).toBe('accent')
  })
})
