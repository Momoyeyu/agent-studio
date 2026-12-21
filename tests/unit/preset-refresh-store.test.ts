import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandPreset, StudioSnapshot } from '../../src/shared/types.ts'

const harness = vi.hoisted(() => ({
  api: {
    onEvent: vi.fn((_cb: (event: unknown) => void) => () => undefined),
    getSnapshot: vi.fn(),
    getRecoveryStatus: vi.fn(async () => null),
    listPresets: vi.fn(),
  },
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import type { StudioHostBridge } from '../../src/renderer/src/bridge/host-bridge.ts'
import { setHostBridge } from '../../src/renderer/src/bridge/runtime.ts'
import type { DetectedCommandPreset } from '../../src/renderer/src/preset-availability.ts'
import { subscribeToStudio } from '../../src/renderer/src/store.ts'
import {
  createStoreCollections,
  dispatchStudioEvent,
  type StoreEventHandlers,
} from '../../src/renderer/src/store-events.ts'
import {
  createPresetRefreshController,
  PRESET_AUTO_REFRESH_MIN_MS,
  refreshPresets,
} from '../../src/renderer/src/store-presets.ts'
import { captureSnapshotStartRevisions } from '../../src/renderer/src/store-revisions.ts'
import { reconcileStudioSnapshot } from '../../src/renderer/src/store-snapshot.ts'

const preset = (
  id: string,
  overrides: Partial<DetectedCommandPreset> = {}
): DetectedCommandPreset => ({
  id,
  base_preset_id: null,
  display_name: id,
  command: id,
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const flushAll = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

const makeSink = () => {
  let token = 0
  const applied: CommandPreset[][] = []
  return {
    applied,
    sink: {
      captureToken: () => token,
      apply: (presets: CommandPreset[], atToken: number) => {
        if (atToken !== token) return
        token += 1
        applied.push(presets)
      },
    },
  }
}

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

const emptySnapshot = (presets: CommandPreset[]): StudioSnapshot =>
  ({
    projects: [],
    tasks: [],
    nodes: [],
    presets,
    handoffs: [],
    interactions: [],
  }) as unknown as StudioSnapshot

describe('preset refresh dedupe, throttle and store revision guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setHostBridge({} as StudioHostBridge, () => () => undefined)
  })

  it('shares one in-flight preset.list({ refresh: true }) across concurrent callers', async () => {
    const pending = deferred<CommandPreset[]>()
    const listPresets = vi.fn(() => pending.promise)
    const target = makeSink()
    const states: boolean[] = []
    const controller = createPresetRefreshController({ listPresets })
    controller.setSink(target.sink)
    controller.subscribe(() => states.push(controller.isRefreshing()))

    const first = controller.refresh()
    const second = controller.refresh({ force: true })
    await Promise.resolve()
    expect(controller.isRefreshing()).toBe(true)
    expect(listPresets).toHaveBeenCalledTimes(1)
    expect(listPresets).toHaveBeenCalledWith({ refresh: true })

    const next = [preset('codex', { installed: false, install_hint: 'npm i -g codex' })]
    pending.resolve(next)
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(target.applied).toEqual([next])
    expect(controller.isRefreshing()).toBe(false)
    expect(states).toEqual([true, false])
  })

  it('throttles passive refreshes, lets force bypass the window, and retries after failures', async () => {
    let clock = 10_000
    const listPresets = vi
      .fn<(input?: { refresh?: boolean }) => Promise<CommandPreset[]>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([preset('claude', { installed: true })])
    const target = makeSink()
    const controller = createPresetRefreshController({
      listPresets,
      now: () => clock,
      minIntervalMs: PRESET_AUTO_REFRESH_MIN_MS,
    })
    controller.setSink(target.sink)

    await expect(controller.refresh()).resolves.toBe(false)
    expect(target.applied).toHaveLength(0)
    expect(controller.isRefreshing()).toBe(false)

    await expect(controller.refresh()).resolves.toBe(true)
    expect(listPresets).toHaveBeenCalledTimes(2)
    await expect(controller.refresh()).resolves.toBe(false)
    expect(listPresets).toHaveBeenCalledTimes(2)

    clock += PRESET_AUTO_REFRESH_MIN_MS
    await expect(controller.refresh()).resolves.toBe(true)
    expect(listPresets).toHaveBeenCalledTimes(3)
    await expect(controller.refresh({ force: true })).resolves.toBe(true)
    expect(listPresets).toHaveBeenCalledTimes(4)

    listPresets.mockResolvedValueOnce({ nope: true } as unknown as CommandPreset[])
    await expect(controller.refresh({ force: true })).resolves.toBe(false)
    expect(target.applied).toHaveLength(3)
  })

  it('never lets an old unbind clear a newer sink and skips results with no bound sink', async () => {
    const listPresets = vi.fn(async () => [preset('claude', { installed: true })])
    const controller = createPresetRefreshController({ listPresets })
    const first = makeSink()
    const second = makeSink()

    await expect(controller.refresh({ force: true })).resolves.toBe(false)
    const unbindFirst = controller.setSink(first.sink)
    controller.setSink(second.sink)
    unbindFirst()
    await expect(controller.refresh({ force: true })).resolves.toBe(true)
    expect(first.applied).toHaveLength(0)
    expect(second.applied).toHaveLength(1)
  })

  it('drops a probe result when a newer presets WS event landed while it was in flight', async () => {
    const pending = deferred<CommandPreset[]>()
    harness.api.getSnapshot.mockResolvedValue(emptySnapshot([]))
    harness.api.listPresets.mockReturnValueOnce(pending.promise)
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const dispose = subscribeToStudio(
      collections,
      handlers,
      { current: 0 },
      { onReady: vi.fn(), onError: vi.fn(), onBootId: vi.fn() }
    )
    await flushAll()
    handlers.setPresets.mockClear()

    const probe = refreshPresets({ force: true })
    await Promise.resolve()
    const fromEvent = [preset('my-alias', { is_builtin: false, installed: true })]
    dispatchStudioEvent(collections, { type: 'presets', presets: fromEvent }, handlers)
    pending.resolve([preset('claude', { installed: true })])
    await probe

    expect(handlers.setPresets).toHaveBeenCalledTimes(1)
    expect(handlers.setPresets).toHaveBeenCalledWith(fromEvent)
    dispose()
  })

  it('applies refreshed presets in subscribeToStudio and blocks an older in-flight snapshot from overwriting them', async () => {
    const stale = deferred<StudioSnapshot>()
    harness.api.getSnapshot.mockReturnValueOnce(stale.promise)
    const refreshed = [preset('codex', { installed: false, install_hint: 'npm i -g codex' })]
    harness.api.listPresets.mockResolvedValueOnce(refreshed)
    const collections = createStoreCollections()
    const handlers = makeHandlers()
    const dispose = subscribeToStudio(
      collections,
      handlers,
      { current: 0 },
      { onReady: vi.fn(), onError: vi.fn(), onBootId: vi.fn() }
    )

    await expect(refreshPresets({ force: true })).resolves.toBe(true)
    expect(handlers.setPresets).toHaveBeenCalledTimes(1)
    expect(handlers.setPresets).toHaveBeenCalledWith(refreshed)
    expect(collections.revisions.presets).toBe(1)

    stale.resolve(emptySnapshot([preset('codex')]))
    await flushAll()
    expect(handlers.setPresets).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('keeps installed/install_hint intact through snapshot hydration and presets WS events', () => {
    const collections = createStoreCollections()
    const detected = [
      preset('claude', { installed: true }),
      preset('codex', { installed: false, install_hint: 'npm i -g codex' }),
    ]
    const startRev = captureSnapshotStartRevisions(collections.revisions, collections)
    const patch = reconcileStudioSnapshot(collections, emptySnapshot(detected), startRev)
    expect(patch.presets).toEqual(detected)

    const handlers = makeHandlers()
    const fromEvent = [preset('kimi', { installed: false, install_hint: 'https://example.com' })]
    dispatchStudioEvent(collections, { type: 'presets', presets: fromEvent }, handlers)
    expect(collections.revisions.presets).toBe(1)
    expect(handlers.setPresets).toHaveBeenCalledWith(fromEvent)
  })
})
