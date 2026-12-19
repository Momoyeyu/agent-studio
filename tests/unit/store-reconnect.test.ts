import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSubscribeResult } from '../../src/shared/chat-types.ts'
import type { RecoveryStatus, StudioSnapshot } from '../../src/shared/types.ts'

const harness = vi.hoisted(() => ({
  api: {
    onEvent: vi.fn(() => () => undefined),
    getSnapshot: vi.fn(),
    getRecoveryStatus: vi.fn(),
    subscribeChat: vi.fn(),
    unsubscribeChat: vi.fn(async () => undefined),
  },
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import type { StudioHostBridge } from '../../src/renderer/src/bridge/host-bridge.ts'
import { setHostBridge } from '../../src/renderer/src/bridge/runtime.ts'
import { subscribeToStudio } from '../../src/renderer/src/store.ts'
import {
  acquireChatSubscription,
  releaseChatSubscription,
} from '../../src/renderer/src/store-chat.ts'
import {
  createStoreCollections,
  type StoreEventHandlers,
} from '../../src/renderer/src/store-events.ts'

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushAll = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

const snapshotWith = (nodeId: string, bootId: string): StudioSnapshot =>
  ({
    kernel_boot_id: bootId,
    projects: [{ id: 'p1' }],
    tasks: [{ id: 't1', project_id: 'p1' }],
    nodes: [{ id: nodeId, task_id: 't1', status: 'running' }],
    presets: [],
    handoffs: [],
    interactions: [],
  }) as unknown as StudioSnapshot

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

let reconnectListeners: Array<() => void> = []
const installReconnect = () => {
  reconnectListeners = []
  setHostBridge({} as StudioHostBridge, (cb) => {
    reconnectListeners.push(cb)
    return () => {
      reconnectListeners = reconnectListeners.filter((item) => item !== cb)
    }
  })
}
const fireReconnect = () => {
  for (const cb of [...reconnectListeners]) cb()
}

describe('subscribeToStudio reconnect hydration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installReconnect()
  })

  afterEach(() => {
    setHostBridge({} as StudioHostBridge)
  })

  it('ignores an older overlapping hydration that resolves after a newer reconnect', async () => {
    const snap1 = deferred<StudioSnapshot>()
    const snap2 = deferred<StudioSnapshot>()
    const rec1 = deferred<RecoveryStatus>()
    const rec2 = deferred<RecoveryStatus>()
    harness.api.getSnapshot.mockReturnValueOnce(snap1.promise).mockReturnValueOnce(snap2.promise)
    harness.api.getRecoveryStatus
      .mockReturnValueOnce(rec1.promise)
      .mockReturnValueOnce(rec2.promise)

    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const onError = vi.fn()
    const onBootId = vi.fn()
    const onReconnectHydrated = vi.fn()
    const stop = subscribeToStudio(
      collections,
      handlers,
      { current: 0 },
      {
        onReady: vi.fn(),
        onError,
        onBootId,
        onReconnectHydrated,
      }
    )

    fireReconnect()
    snap2.resolve(snapshotWith('n-new', 'boot-2'))
    rec2.resolve({ phase: 'idle', items: [] } as unknown as RecoveryStatus)
    await flushAll()
    snap1.resolve(snapshotWith('n-old', 'boot-1'))
    rec1.resolve({ phase: 'running', items: [] } as unknown as RecoveryStatus)
    await flushAll()

    expect(collections.nodes.map((n) => n.id)).toEqual(['n-new'])
    expect(handlers.setNodes).toHaveBeenCalledTimes(1)
    expect(onBootId).toHaveBeenCalledTimes(1)
    expect(onBootId).toHaveBeenCalledWith('boot-2')
    expect(handlers.setRecoveryStatus).toHaveBeenCalledTimes(1)
    expect(handlers.setRecoveryStatus).toHaveBeenCalledWith({ phase: 'idle', items: [] })
    expect(onReconnectHydrated).toHaveBeenCalledTimes(1)
    expect(onReconnectHydrated).toHaveBeenCalledWith(collections.tasks)
    stop()
  })

  it('clears a previous hydration error on the next successful snapshot and only syncs reports on reconnect', async () => {
    harness.api.getRecoveryStatus.mockResolvedValue(null)
    harness.api.getSnapshot
      .mockRejectedValueOnce(new Error('synthetic gap'))
      .mockResolvedValueOnce(snapshotWith('n-1', 'boot-1'))
      .mockResolvedValueOnce(snapshotWith('n-1', 'boot-1'))

    const handlers = makeHandlers()
    const onError = vi.fn()
    const onReconnectHydrated = vi.fn()
    const stop = subscribeToStudio(
      createStoreCollections(),
      handlers,
      { current: 0 },
      {
        onReady: vi.fn(),
        onError,
        onBootId: vi.fn(),
        onReconnectHydrated,
      }
    )
    await flushAll()
    expect(onError).toHaveBeenLastCalledWith('synthetic gap')
    expect(onReconnectHydrated).not.toHaveBeenCalled()

    fireReconnect()
    await flushAll()
    expect(onError).toHaveBeenLastCalledWith(null)
    expect(onReconnectHydrated).toHaveBeenCalledTimes(1)
    stop()
  })
})

describe('store-chat reconnect re-subscribe', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    installReconnect()
  })

  afterEach(() => {
    releaseChatSubscription('n-chat')
    setHostBridge({} as StudioHostBridge)
  })

  it('compensates with unsubscribeChat when the node is released while a reconnect subscribe is in flight', async () => {
    const initial: ChatSubscribeResult = {
      node_id: 'n-chat',
      capability: 'jsonl',
      segments: [],
      page: { node_id: 'n-chat', items: [], has_more: false, oldest_seq: null },
    }
    const pendingReconnect = deferred<ChatSubscribeResult>()
    harness.api.subscribeChat
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(pendingReconnect.promise)

    acquireChatSubscription('n-chat')
    await flushAll()
    expect(harness.api.unsubscribeChat).not.toHaveBeenCalled()

    fireReconnect()
    releaseChatSubscription('n-chat')
    expect(harness.api.unsubscribeChat).toHaveBeenCalledTimes(1)

    pendingReconnect.resolve(initial)
    await flushAll()
    expect(harness.api.unsubscribeChat).toHaveBeenCalledTimes(2)
    expect(harness.api.unsubscribeChat).toHaveBeenLastCalledWith('n-chat')
  })
})
