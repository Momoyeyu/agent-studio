import { useSyncExternalStore } from 'react'
import type { CommandPreset } from '../../shared/types.ts'
import { api } from './api.ts'

/** Passive mount refreshes within this window reuse the previous login-shell PATH probe. */
export const PRESET_AUTO_REFRESH_MIN_MS = 3000

export interface PresetRefreshSink {
  /** Revision token captured right before the RPC starts. */
  readonly captureToken: () => number
  /** Applies the probe result only when `token` is still current (no newer WS `presets` event landed). */
  readonly apply: (presets: CommandPreset[], token: number) => void
}

export interface PresetRefreshController {
  readonly refresh: (options?: { force?: boolean }) => Promise<boolean>
  readonly isRefreshing: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  /** Registers `sink` and returns an unbind that never clears a newer sink. */
  readonly setSink: (sink: PresetRefreshSink) => () => void
}

/**
 * Coordinates `preset.list({ refresh: true })` across all open pickers and Settings: concurrent
 * callers share one in-flight probe, passive callers respect `minIntervalMs`, and `force` (manual
 * refresh button or `cli_not_installed` rejection) bypasses the interval but still joins in-flight.
 */
export const createPresetRefreshController = (deps: {
  listPresets: (input?: { refresh?: boolean }) => Promise<CommandPreset[]>
  now?: () => number
  minIntervalMs?: number
}): PresetRefreshController => {
  const now = deps.now ?? Date.now
  const minIntervalMs = deps.minIntervalMs ?? PRESET_AUTO_REFRESH_MIN_MS
  const listeners = new Set<() => void>()
  let sink: PresetRefreshSink | null = null
  let inFlight: Promise<boolean> | null = null
  let refreshing = false
  let lastFinishedAt = Number.NEGATIVE_INFINITY

  const setRefreshing = (next: boolean) => {
    if (refreshing === next) return
    refreshing = next
    for (const listener of [...listeners]) listener()
  }

  const refresh: PresetRefreshController['refresh'] = (options) => {
    if (inFlight) return inFlight
    if (!options?.force && now() - lastFinishedAt < minIntervalMs) return Promise.resolve(false)
    const activeSink = sink
    const token = activeSink?.captureToken() ?? 0
    setRefreshing(true)
    inFlight = Promise.resolve()
      .then(() => deps.listPresets({ refresh: true }))
      .then((presets) => {
        if (!Array.isArray(presets) || !activeSink || sink !== activeSink) return false
        lastFinishedAt = now()
        activeSink.apply(presets, token)
        return true
      })
      .catch(() => false)
      .finally(() => {
        inFlight = null
        setRefreshing(false)
      })
    return inFlight
  }

  return {
    refresh,
    isRefreshing: () => refreshing,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setSink: (next) => {
      sink = next
      return () => {
        if (sink === next) sink = null
      }
    },
  }
}

const controller = createPresetRefreshController({
  listPresets: (input) => api.listPresets(input),
})

/** Studio store registers here so refreshed presets bump the `presets` revision (stale snapshots lose). */
export const bindPresetRefreshSink = (sink: PresetRefreshSink): (() => void) =>
  controller.setSink(sink)

export const refreshPresets = (options?: { force?: boolean }): Promise<boolean> =>
  controller.refresh(options)

export const usePresetRefresh = () => {
  const refreshing = useSyncExternalStore(
    controller.subscribe,
    controller.isRefreshing,
    () => false
  )
  return { refreshing, refreshPresets }
}
