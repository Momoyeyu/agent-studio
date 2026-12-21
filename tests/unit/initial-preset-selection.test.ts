import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandPreset } from '../../src/shared/types.ts'

const hookHarness = vi.hoisted(() => {
  let slots: unknown[] = []
  let cursor = 0
  return {
    useRef: <T>(initial: T) => {
      const index = cursor++
      if (index >= slots.length) slots[index] = { current: initial }
      return slots[index] as { current: T }
    },
    useCallback: <T>(fn: T) => fn,
    useEffect: (effect: () => void) => {
      effect()
    },
    render: <T>(run: () => T): T => {
      cursor = 0
      return run()
    },
    reset: () => {
      slots = []
      cursor = 0
    },
  }
})

vi.mock('react', () => ({
  useRef: hookHarness.useRef,
  useCallback: hookHarness.useCallback,
  useEffect: hookHarness.useEffect,
}))

import { useInitialPresetSelection } from '../../src/renderer/src/hooks/useInitialPresetSelection.ts'
import { isLaunchBlockedByInstall } from '../../src/renderer/src/preset-availability.ts'

const preset = (id: string, installed?: boolean): CommandPreset => ({
  id,
  base_preset_id: null,
  display_name: id,
  command: id,
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
  ...(installed === undefined ? {} : { installed }),
})

describe('useInitialPresetSelection', () => {
  beforeEach(() => hookHarness.reset())

  it('preselects an installed CLI on open and after a late cold-start probe while untouched', () => {
    let presetId = 'claude'
    const setPresetId = vi.fn((next: string) => {
      presetId = next
    })
    const unprobed = [preset('claude'), preset('kimi')]

    hookHarness.render(() =>
      useInitialPresetSelection({ open: true, presets: unprobed, presetId, setPresetId })
    )
    expect(setPresetId).not.toHaveBeenCalled()

    const probed = [preset('claude', false), preset('kimi', true)]
    hookHarness.render(() =>
      useInitialPresetSelection({ open: true, presets: probed, presetId, setPresetId })
    )
    expect(setPresetId).toHaveBeenCalledExactlyOnceWith('kimi')
    expect(presetId).toBe('kimi')
  })

  it('never switches after the user picks a preset, even when a refresh marks it uninstalled', () => {
    let presetId = 'claude'
    const setPresetId = vi.fn((next: string) => {
      presetId = next
    })
    const installed = [preset('claude', true), preset('codex', true), preset('kimi', true)]

    const onUserSelect = vi.fn()
    const { onPresetChange } = hookHarness.render(() =>
      useInitialPresetSelection({
        open: true,
        presets: installed,
        presetId,
        setPresetId,
        onUserSelect,
      })
    )
    presetId = 'codex'
    onPresetChange()
    expect(onUserSelect).toHaveBeenCalledTimes(1)

    const afterUninstall = [preset('claude', false), preset('codex', false), preset('kimi', true)]
    hookHarness.render(() =>
      useInitialPresetSelection({ open: true, presets: afterUninstall, presetId, setPresetId })
    )
    expect(setPresetId).not.toHaveBeenCalled()
    expect(presetId).toBe('codex')
    expect(isLaunchBlockedByInstall(afterUninstall[1], false)).toBe(true)

    // Closing and reopening starts a fresh blank form that preselects an installed CLI again.
    hookHarness.render(() =>
      useInitialPresetSelection({ open: false, presets: afterUninstall, presetId, setPresetId })
    )
    hookHarness.render(() =>
      useInitialPresetSelection({ open: true, presets: afterUninstall, presetId, setPresetId })
    )
    expect(setPresetId).toHaveBeenCalledExactlyOnceWith('kimi')
  })

  it('keeps an installed parent preset for child recruit and replaces a custom parent preset', () => {
    const list = [preset('claude', false), preset('kimi', true)]
    const setPresetId = vi.fn()
    hookHarness.render(() =>
      useInitialPresetSelection({
        open: true,
        presets: list,
        preferredId: 'custom',
        presetId: 'custom',
        setPresetId,
      })
    )
    expect(setPresetId).toHaveBeenCalledExactlyOnceWith('kimi')
  })
})
