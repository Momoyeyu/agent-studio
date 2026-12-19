import { describe, expect, it, vi } from 'vitest'
import {
  createStoreCollections,
  dispatchStudioEvent,
  type StoreEventHandlers,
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

describe('dispatchStudioEvent', () => {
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

  it('prunes tasks, interactions, and reports when their parent project disappears', () => {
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

    expect(collections.tasks.map((t) => t.id)).toEqual(['t2'])
    expect(Object.keys(collections.interactions)).toEqual(['n2'])
    expect(handlers.pruneReportsForTasks).toHaveBeenCalledWith(new Set(['t1']))
    expect(collections.revisions.projects).toBe(1)
    expect(collections.revisions.interactions).toBe(1)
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
})
