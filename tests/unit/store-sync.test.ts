import { describe, expect, it, vi } from 'vitest'
import {
  createStoreCollections,
  dispatchStudioEvent,
  type StoreEventHandlers,
  updateTaskInCollections,
} from '../../src/renderer/src/store-events.ts'
import { captureSnapshotStartRevisions } from '../../src/renderer/src/store-revisions.ts'
import { reconcileStudioSnapshot } from '../../src/renderer/src/store-snapshot.ts'
import type {
  AgentNode,
  NodeInteractionState,
  Project,
  StudioSnapshot,
  Task,
} from '../../src/shared/types.ts'

const makeHandlers = () =>
  ({
    setProjects: vi.fn(),
    setTasks: vi.fn(),
    setNodes: vi.fn(),
    setPresets: vi.fn(),
    setHandoffs: vi.fn(),
    setInteractions: vi.fn(),
    setRecoveryStatus: vi.fn(),
    bumpRecoveryRevision: vi.fn(),
    notifyHandoff: vi.fn(),
    notifyInteractionEscalated: vi.fn(),
    notifyTerminal: vi.fn(),
    refreshReports: vi.fn(),
    pruneReportsForTasks: vi.fn(),
    syncPrunedMemory: vi.fn(),
  }) satisfies StoreEventHandlers

describe('applying a task move response', () => {
  it('preserves a newer pin and ignores a move response after task deletion', () => {
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const moved: Task = {
      id: 't1',
      project_id: null,
      name: 'Task',
      root_node_id: 'n1',
      created_at: 1,
      updated_at: 2,
      pinned_at: null,
    }
    const pinned = { ...moved, pinned_at: 3, updated_at: 3 }
    dispatchStudioEvent(collections, { type: 'tasks', project_id: null, tasks: [pinned] }, handlers)
    expect(updateTaskInCollections(collections, moved)).toEqual([pinned])
    dispatchStudioEvent(collections, { type: 'tasks', project_id: null, tasks: [] }, handlers)
    dispatchStudioEvent(collections, { type: 'nodes', task_id: moved.id, nodes: [] }, handlers)
    expect(updateTaskInCollections(collections, moved)).toEqual([])
  })
})

describe('dispatchStudioEvent', () => {
  it('keeps newer archive and restore responses when earlier task events arrive', () => {
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const original: Task = {
      id: 't1',
      project_id: null,
      name: 'Task',
      root_node_id: 'n1',
      created_at: 1,
      updated_at: 1,
      pinned_at: 1,
      archived_at: null,
    }
    collections.tasks = [original]
    collections.nodes = [{ id: 'n1', task_id: 't1' } as AgentNode]
    const archived = { ...original, archived_at: 3, updated_at: 3 }
    updateTaskInCollections(collections, archived)
    dispatchStudioEvent(
      collections,
      { type: 'tasks', project_id: null, tasks: [original] },
      handlers
    )
    expect(collections.tasks).toEqual([archived])

    const restored = { ...archived, archived_at: null, updated_at: 4 }
    updateTaskInCollections(collections, restored)
    dispatchStudioEvent(
      collections,
      { type: 'tasks', project_id: null, tasks: [archived] },
      handlers
    )
    expect(collections.tasks).toEqual([restored])
    expect(collections.nodes).toHaveLength(1)
    expect(handlers.pruneReportsForTasks).not.toHaveBeenCalled()
  })

  it('delivers terminal output without bumping any metadata collection revision', () => {
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const before = { ...collections.revisions }

    dispatchStudioEvent(
      collections,
      { type: 'terminal', node_id: 'n1', data: 'hello', end_offset: 5 },
      handlers
    )

    expect(handlers.notifyTerminal).toHaveBeenCalledWith('n1', 'hello', 5)
    expect(collections.revisions).toEqual(before)
  })

  it('keeps tasks, interactions and reports when a project disappears, until task and node events settle ownership', () => {
    const collections = createStoreCollections()
    collections.tasks = [
      { id: 't1', project_id: 'p1' } as Task,
      { id: 't2', project_id: 'p2' } as Task,
    ]
    collections.interactions = {
      n1: { node_id: 'n1', task_id: 't1' } as NodeInteractionState,
      n2: { node_id: 'n2', task_id: 't2' } as NodeInteractionState,
    }
    const handlers = makeHandlers()
    const projects = [{ id: 'p2' } as Project]

    dispatchStudioEvent(collections, { type: 'projects', projects }, handlers)

    expect(collections.tasks.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(Object.keys(collections.interactions)).toEqual(['n1', 'n2'])
    expect(handlers.pruneReportsForTasks).not.toHaveBeenCalled()
    dispatchStudioEvent(collections, { type: 'tasks', project_id: 'p1', tasks: [] }, handlers)
    dispatchStudioEvent(collections, { type: 'nodes', task_id: 't1', nodes: [] }, handlers)
    expect(collections.tasks.map((t) => t.id)).toEqual(['t2'])
    expect(Object.keys(collections.interactions)).toEqual(['n2'])
    expect(handlers.pruneReportsForTasks).toHaveBeenCalledWith(new Set(['t1']))
    expect(collections.revisions.projects).toBe(1)
    expect(collections.revisions.interactions).toBe(1)
  })

  it.each([
    true,
    false,
  ])('preserves active task membership across bucket moves (destination first: %s)', (destinationFirst) => {
    const collections = createStoreCollections()
    const task = { id: 't', project_id: 'a', storage_dir: '/old/.agent-studio/tasks/t' } as Task
    const node = {
      id: 'n',
      task_id: task.id,
      cwd: '/old',
      session_id: 'session',
      status: 'running',
    } as AgentNode
    collections.tasks = [task]
    collections.nodes = [node]
    collections.interactions = { n: { node_id: 'n', task_id: 't' } as NodeInteractionState }
    const handlers = makeHandlers()
    const move = (from: string | null, to: string | null) => {
      const start = captureSnapshotStartRevisions(collections.revisions, collections)
      const prior = collections.tasks[0]!
      const moved = { ...prior, project_id: to }
      const destination = { type: 'tasks' as const, project_id: to, tasks: [moved] }
      const source = { type: 'tasks' as const, project_id: from, tasks: [] }
      for (const event of destinationFirst ? [destination, source] : [source, destination]) {
        dispatchStudioEvent(collections, event, handlers)
        expect(collections.tasks).toHaveLength(1)
        expect(collections.nodes[0]).toBe(node)
      }
      reconcileStudioSnapshot(
        collections,
        {
          projects: [{ id: 'a' }, { id: 'b' }] as Project[],
          tasks: [prior],
          nodes: [node],
          presets: [],
          interactions: Object.values(collections.interactions),
        },
        start
      )
      expect(collections.tasks).toEqual([moved])
    }
    move('a', 'b')
    move('b', null)
    dispatchStudioEvent(collections, { type: 'projects', projects: [] }, handlers)
    expect(collections.tasks[0]?.project_id).toBeNull()
    expect(handlers.pruneReportsForTasks).not.toHaveBeenCalled()
    expect(collections.interactions.n?.task_id).toBe('t')
    expect(collections.nodes[0]).toBe(node)
    expect(collections.pendingTaskRemovals.size).toBe(0)
  })

  it('keeps a source-first move through a partial snapshot and clears pending removal on authoritative reconciliation', () => {
    const collections = createStoreCollections()
    const task = { id: 'moving', project_id: 'a' } as Task
    const moved = { ...task, project_id: null }
    const unrelated = { id: 'keep', project_id: 'b' } as Task
    const node = { id: 'root', task_id: task.id } as AgentNode
    const handlers = makeHandlers()
    collections.tasks = [task, unrelated]
    collections.nodes = [node]
    const start = captureSnapshotStartRevisions(collections.revisions, collections)
    dispatchStudioEvent(collections, { type: 'tasks', project_id: 'a', tasks: [] }, handlers)
    reconcileStudioSnapshot(
      collections,
      {
        projects: [{ id: 'b' }] as Project[],
        tasks: [moved, unrelated],
        nodes: [node],
        presets: [],
      },
      start
    )
    expect(collections.tasks.find(({ id }) => id === task.id)).toBe(task)
    expect(collections.pendingTaskRemovals.has(task.id)).toBe(true)
    const authoritative = captureSnapshotStartRevisions(collections.revisions, collections)
    dispatchStudioEvent(
      collections,
      { type: 'tasks', project_id: 'b', tasks: [unrelated] },
      handlers
    )
    reconcileStudioSnapshot(
      collections,
      {
        projects: [{ id: 'b' }] as Project[],
        tasks: [moved, unrelated],
        nodes: [node],
        presets: [],
      },
      authoritative
    )
    expect(collections.tasks.find(({ id }) => id === task.id)).toEqual(moved)
    expect(collections.pendingTaskRemovals.size).toBe(0)
    expect(collections.nodes).toEqual([node])
  })

  it('notifies escalation listeners only when escalated_to_user transitions to true', () => {
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const base = { node_id: 'n1', task_id: 't1' }

    dispatchStudioEvent(
      collections,
      {
        type: 'interaction',
        interaction: { ...base, escalated_to_user: false } as NodeInteractionState,
      },
      handlers
    )
    dispatchStudioEvent(
      collections,
      {
        type: 'interaction',
        interaction: { ...base, escalated_to_user: true } as NodeInteractionState,
      },
      handlers
    )
    dispatchStudioEvent(
      collections,
      {
        type: 'interaction',
        interaction: { ...base, escalated_to_user: true } as NodeInteractionState,
      },
      handlers
    )

    expect(handlers.notifyInteractionEscalated).toHaveBeenCalledTimes(1)
    dispatchStudioEvent(collections, { type: 'interaction_cleared', node_id: 'n1' }, handlers)
    expect(collections.interactions).toEqual({})
  })
})

describe('reconcileStudioSnapshot', () => {
  it('skips collections updated by live events while hydrating the rest', () => {
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const startRev = captureSnapshotStartRevisions(collections.revisions, collections)
    const liveNodes = [{ id: 'live-node', task_id: 't1' } as AgentNode]
    dispatchStudioEvent(collections, { type: 'nodes', task_id: 't1', nodes: liveNodes }, handlers)

    const snapshot: StudioSnapshot = {
      projects: [{ id: 'p1' } as Project],
      tasks: [{ id: 't1', project_id: 'p1' } as Task],
      nodes: [{ id: 'stale-node', task_id: 't1' } as AgentNode],
      presets: [],
      handoffs: [],
      interactions: [],
    }
    const patch = reconcileStudioSnapshot(collections, snapshot, startRev)

    // t1 raced with a live event: its live node is kept (identity preserved) while untouched scopes still merge.
    expect(patch.nodes).toEqual(liveNodes)
    expect(patch.nodes?.[0]).toBe(liveNodes[0])
    expect(collections.nodes).toEqual(liveNodes)
    expect(patch.projects).toEqual(snapshot.projects)
    expect(patch.tasks).toEqual(snapshot.tasks)
    expect(patch.presets).toEqual([])
  })

  it('merges untouched tasks and projects from the snapshot when another scope raced hydration', () => {
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const notifyLifecycle = vi.fn()
    const t1Node = { id: 'n-t1', task_id: 't1', status: 'running' } as AgentNode
    const t2OldNode = { id: 'n-t2-old', task_id: 't2', status: 'stopped' } as AgentNode
    const t2GoneNode = { id: 'n-t2-gone', task_id: 't2', status: 'running' } as AgentNode
    collections.projects = [{ id: 'p1' } as Project, { id: 'p2' } as Project]
    collections.tasks = [
      { id: 't1', project_id: 'p1', name: 'T1' } as Task,
      { id: 't2', project_id: 'p2', name: 'T2 old' } as Task,
      { id: 't-p3-gone', project_id: 'p3', name: 'Gone' } as Task,
    ]
    collections.nodes = [t1Node, t2OldNode, t2GoneNode]
    collections.interactions = {
      'n-t2-gone': { node_id: 'n-t2-gone', task_id: 't2' } as NodeInteractionState,
      'n-t1': { node_id: 'n-t1', task_id: 't1' } as NodeInteractionState,
    }

    const startRev = captureSnapshotStartRevisions(collections.revisions, collections)
    // Live events for t1 (task p1) arrive while the reconnect snapshot is in flight.
    dispatchStudioEvent(
      collections,
      { type: 'nodes', task_id: 't1', nodes: [{ ...t1Node, unread_count: 3 } as AgentNode] },
      handlers
    )
    dispatchStudioEvent(
      collections,
      {
        type: 'tasks',
        project_id: 'p1',
        tasks: [{ id: 't1', project_id: 'p1', name: 'T1 live' } as Task],
      },
      handlers
    )
    const liveT1Node = collections.nodes.find((n) => n.id === 'n-t1')

    // Snapshot captured during the gap: t2 renamed + n-t2-old now running + n-t2-gone deleted + p3 deleted.
    const t2NewNode = { id: 'n-t2-old', task_id: 't2', status: 'running' } as AgentNode
    const snapshot: StudioSnapshot = {
      projects: [{ id: 'p1' } as Project, { id: 'p2' } as Project],
      tasks: [
        { id: 't1', project_id: 'p1', name: 'T1 stale' } as Task,
        { id: 't2', project_id: 'p2', name: 'T2 renamed' } as Task,
      ],
      nodes: [{ id: 'n-t1', task_id: 't1', status: 'running' } as AgentNode, t2NewNode],
      presets: [],
      handoffs: [],
      interactions: [],
    }
    const patch = reconcileStudioSnapshot(collections, snapshot, startRev, notifyLifecycle)

    expect(Object.fromEntries((patch.tasks ?? []).map((t) => [t.id, t.name]))).toEqual({
      t1: 'T1 live',
      t2: 'T2 renamed',
    })
    expect(patch.nodes?.find((n) => n.id === 'n-t1')).toBe(liveT1Node)
    expect(patch.nodes?.find((n) => n.id === 'n-t2-old')).toBe(t2NewNode)
    expect(patch.nodes?.some((n) => n.id === 'n-t2-gone')).toBe(false)
    expect(patch.interactions).toEqual({})
    expect(notifyLifecycle).toHaveBeenCalledWith('n-t2-old', true)
    expect(notifyLifecycle).toHaveBeenCalledWith('n-t2-gone', null)
  })

  it('reconciles terminal sessions on reconnect even without a racing node event', () => {
    const collections = createStoreCollections()
    const task = { id: 't1', project_id: 'p1' } as Task
    const node = (id: string, status: AgentNode['status']) =>
      ({ id, task_id: task.id, status }) as AgentNode
    const unchanged = node('unchanged', 'running')
    collections.tasks = [task]
    collections.nodes = [
      unchanged,
      node('stops', 'idle'),
      node('removed', 'running'),
      node('starts', 'stopped'),
    ]
    const start = captureSnapshotStartRevisions(collections.revisions, collections)
    const notify = vi.fn()
    const snapshot: StudioSnapshot = {
      projects: [{ id: 'p1' } as Project],
      tasks: [task],
      presets: [],
      nodes: [{ ...unchanged }, node('stops', 'stopped'), node('starts', 'starting')],
    }
    const patch = reconcileStudioSnapshot(collections, snapshot, start, notify)
    expect(notify).toHaveBeenCalledTimes(3)
    expect(notify).toHaveBeenCalledWith('stops', false)
    expect(notify).toHaveBeenCalledWith('removed', null)
    expect(notify).toHaveBeenCalledWith('starts', true)
    expect(patch.nodes?.[0]).toBe(unchanged)
    expect(patch.nodes).toBe(collections.nodes)
    expect(reconcileStudioSnapshot(collections, snapshot, start, notify).nodes).toBe(patch.nodes)
    expect(notify).toHaveBeenCalledTimes(3)
  })

  it('does not revive a deleted node’s interaction from a racing snapshot', () => {
    const collections = createStoreCollections()
    const root = { id: 'keep', task_id: 'task' } as AgentNode
    const gone = { id: 'gone', task_id: 'task' } as AgentNode
    collections.nodes = [root, gone]
    const start = captureSnapshotStartRevisions(collections.revisions, collections)
    dispatchStudioEvent(
      collections,
      { type: 'nodes', task_id: 'task', nodes: [root] },
      makeHandlers()
    )
    const patch = reconcileStudioSnapshot(
      collections,
      {
        projects: [],
        tasks: [{ id: 'task' } as Task],
        presets: [],
        nodes: [root, gone],
        interactions: [{ node_id: 'gone', task_id: 'task' } as NodeInteractionState],
      },
      start
    )
    expect(patch.nodes).toEqual([root])
    expect(patch.interactions).toEqual({})
  })
})
