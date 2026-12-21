import { describe, expect, it } from 'vitest'
import {
  DecisionAttentionTracker,
  LIVING_PARENT_GRACE_MS,
} from '../../src/shared/decision-attention.ts'
import type {
  AgentNode,
  NodeInteractionKind,
  NodeInteractionState,
  Project,
  StudioEvent,
  StudioSnapshot,
  Task,
} from '../../src/shared/types.ts'

const T0 = 1_800_000_000_000

const makeProject = (id = 'p1'): Project =>
  ({ id, name: `Project ${id}`, root_dir: `/repo/${id}` }) as Project

const makeTask = (id = 't1', projectId = 'p1'): Task =>
  ({ id, project_id: projectId, name: `Task ${id}`, root_node_id: 'root' }) as Task

const makeNode = (
  id: string,
  parentId: string | null,
  status: AgentNode['status'] = 'running',
  taskId = 't1'
): AgentNode =>
  ({
    id,
    task_id: taskId,
    parent_id: parentId,
    name: id,
    role: parentId ? 'worker' : 'leader',
    status,
    unread_count: 0,
  }) as AgentNode

const makeInteraction = (
  nodeId: string,
  overrides: Partial<NodeInteractionState> = {},
  kind: NodeInteractionKind = 'permission'
): NodeInteractionState => ({
  id: `ix-${nodeId}`,
  task_id: 't1',
  node_id: nodeId,
  kind,
  label: '允许执行 Bash 命令',
  excerpt: 'Allow Bash?',
  detected_at: T0,
  updated_at: T0,
  notified_parent_at: null,
  escalated_to_user: false,
  escalation_note: null,
  ...overrides,
})

const baseSnapshot = (): StudioSnapshot =>
  ({
    projects: [makeProject()],
    tasks: [makeTask()],
    nodes: [makeNode('root', null), makeNode('worker', 'root')],
    presets: [],
    handoffs: {},
    interactions: [],
  }) as unknown as StudioSnapshot

describe('DecisionAttentionTracker', () => {
  it('applies 15s grace with a living parent, immediate for root or dead parent', () => {
    const tracker = new DecisionAttentionTracker()
    tracker.hydrate(baseSnapshot(), T0)

    tracker.applyEvent({ type: 'interaction', interaction: makeInteraction('worker') }, T0)
    const rootResult = tracker.applyEvent(
      { type: 'interaction', interaction: makeInteraction('root', {}, 'question') },
      T0
    )
    expect(rootResult?.count).toBe(1)
    expect(rootResult?.newlyAttention.map((i) => i.node_id)).toEqual(['root'])
    expect(rootResult?.nextDueAt).toBe(T0 + LIVING_PARENT_GRACE_MS)

    const early = tracker.tick(T0 + LIVING_PARENT_GRACE_MS - 1)
    expect(early.newlyAttention).toHaveLength(0)
    const due = tracker.tick(T0 + LIVING_PARENT_GRACE_MS)
    expect(due.count).toBe(2)
    expect(due.newlyAttention.map((i) => i.node_id)).toEqual(['worker'])
  })

  it('treats a worker whose parent exited as immediately needing attention', () => {
    const tracker = new DecisionAttentionTracker()
    const snap = baseSnapshot()
    snap.nodes = [makeNode('root', null, 'exited'), makeNode('worker', 'root')]
    tracker.hydrate(snap, T0)
    const result = tracker.applyEvent(
      { type: 'interaction', interaction: makeInteraction('worker', {}, 'login') },
      T0
    )
    expect(result?.newlyAttention.map((i) => i.node_id)).toEqual(['worker'])
  })

  it('ignores non-blocking kinds and handled prompts within grace', () => {
    const tracker = new DecisionAttentionTracker()
    tracker.hydrate(baseSnapshot(), T0)
    tracker.applyEvent(
      { type: 'interaction', interaction: makeInteraction('root', {}, 'modal') },
      T0
    )
    expect(tracker.count).toBe(0)

    tracker.applyEvent({ type: 'interaction', interaction: makeInteraction('worker') }, T0)
    tracker.applyEvent(
      { type: 'interaction_cleared', node_id: 'worker', task_id: 't1' },
      T0 + 5_000
    )
    const after = tracker.tick(T0 + 20_000)
    expect(after.count).toBe(0)
    expect(after.newlyAttention).toHaveLength(0)
  })

  it('dedups per attention cycle and restarts a cycle only after clearing', () => {
    const tracker = new DecisionAttentionTracker()
    tracker.hydrate(baseSnapshot(), T0)
    tracker.applyEvent({ type: 'interaction', interaction: makeInteraction('worker') }, T0)
    expect(tracker.tick(T0 + 15_000).newlyAttention).toHaveLength(1)

    const escalated = tracker.applyEvent(
      {
        type: 'interaction',
        interaction: makeInteraction('worker', {
          escalated_to_user: true,
          escalation_note: '需要生产环境发布确认',
        }),
      },
      T0 + 16_000
    )
    expect(escalated?.count).toBe(1)
    expect(escalated?.newlyAttention).toHaveLength(0)

    tracker.applyEvent(
      { type: 'interaction_cleared', node_id: 'worker', task_id: 't1' },
      T0 + 20_000
    )
    expect(tracker.count).toBe(0)
    const nextCycle = tracker.applyEvent(
      {
        type: 'interaction',
        interaction: makeInteraction('worker', { escalated_to_user: true }, 'trust'),
      },
      T0 + 21_000
    )
    expect(nextCycle?.newlyAttention).toHaveLength(1)
  })

  it('restores count on hydration without replaying backlog notifications and prunes deleted tasks', () => {
    const tracker = new DecisionAttentionTracker()
    const snap = baseSnapshot()
    snap.interactions = [makeInteraction('root', { escalated_to_user: true })]
    const hydrated = tracker.hydrate(snap, T0)
    expect(hydrated.count).toBe(1)
    expect(hydrated.newlyAttention).toHaveLength(0)

    const removed = tracker.applyEvent({ type: 'tasks', project_id: 'p1', tasks: [] }, T0 + 100)
    expect(removed?.count).toBe(0)
  })

  it.each(['projects', 'tasks'])('keeps unrelated decisions through %s changes', (kind) => {
    const tracker = new DecisionAttentionTracker()
    const snap = baseSnapshot()
    const firstProject = snap.projects[0]!
    const firstTask = snap.tasks[0]!
    const secondProject = makeProject('p2')
    const secondTask = makeTask('t2', kind === 'projects' ? secondProject.id : firstProject.id)
    snap.projects.push(secondProject)
    snap.tasks.push(secondTask)
    snap.nodes.push(makeNode('other-root', null, 'running', secondTask.id))
    snap.interactions = [
      makeInteraction('root'),
      makeInteraction('worker'),
      makeInteraction('other-root', { task_id: secondTask.id }),
    ]
    const initial = tracker.hydrate(snap, T0)
    expect(initial.count).toBe(2)
    expect(initial.nextDueAt).toBe(T0 + LIVING_PARENT_GRACE_MS)

    const thirdProject = makeProject('p3')
    const thirdTask = makeTask('t3', firstProject.id)
    const updates: StudioEvent[] =
      kind === 'projects'
        ? [
            { type: 'projects', projects: [firstProject, secondProject, thirdProject] },
            {
              type: 'projects',
              projects: [{ ...firstProject, name: 'Renamed' }, secondProject, thirdProject],
            },
            { type: 'projects', projects: [firstProject, thirdProject] },
          ]
        : [
            { type: 'tasks', project_id: 'p1', tasks: [firstTask, secondTask, thirdTask] },
            {
              type: 'tasks',
              project_id: 'p1',
              tasks: [{ ...firstTask, name: 'Renamed' }, secondTask, thirdTask],
            },
            { type: 'tasks', project_id: 'p1', tasks: [firstTask, thirdTask] },
          ]
    for (const [index, event] of updates.entries()) {
      const result = tracker.applyEvent(event, T0 + 100 * (index + 1))
      const expectedCount = index === 2 ? 1 : 2
      expect(result?.count).toBe(expectedCount)
      expect(result?.newlyAttention).toEqual([])
      expect(result?.nextDueAt).toBe(T0 + LIVING_PARENT_GRACE_MS)
      const refreshed = tracker.applyEvent(
        { type: 'nodes', task_id: firstTask.id, nodes: snap.nodes.slice(0, 2) },
        T0 + 100 * (index + 1)
      )
      expect(refreshed?.count).toBe(expectedCount)
    }
    expect(tracker.isAttentionActive('root')).toBe(true)
    expect(tracker.isAttentionActive('other-root')).toBe(false)
    expect(tracker.getTaskContext(secondTask.id)).toBeNull()
    const due = tracker.tick(T0 + LIVING_PARENT_GRACE_MS)
    expect(due.count).toBe(2)
    expect(due.newlyAttention.map((item) => item.node_id)).toEqual(['worker'])
  })
})
