import { describe, expect, it, vi } from 'vitest'
import {
  createStoreCollections,
  dispatchStudioEvent,
  type StoreEventHandlers,
} from '../../src/renderer/src/store-events.ts'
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
    const startRev = { ...collections.revisions }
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

    expect(patch.nodes).toBeUndefined()
    expect(collections.nodes).toEqual(liveNodes)
    expect(patch.projects).toEqual(snapshot.projects)
    expect(patch.tasks).toEqual(snapshot.tasks)
    expect(patch.presets).toEqual([])
  })
})
