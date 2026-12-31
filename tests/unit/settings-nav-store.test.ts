import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  consumePendingSettingsSection,
  requestSettingsSection,
  resetSettingsSectionRequestsForTest,
  subscribeSettingsSectionRequests,
  takePendingSettingsSection,
} from '../../src/renderer/src/settings-nav-store.ts'

describe('renderer-local Settings section navigation (#25)', () => {
  beforeEach(() => resetSettingsSectionRequestsForTest())
  afterEach(() => resetSettingsSectionRequestsForTest())

  const makeDeps = (dirty: boolean) => {
    const opened: string[] = []
    const state = { dirty, open: false, pendingExit: null as (() => void) | null }
    const deps = {
      isDirty: () => state.dirty,
      openSection: vi.fn((section: 'general' | 'llm' | 'voice' | string) => {
        opened.push(section)
        state.open = true
      }),
      requestClose: vi.fn((afterClose: () => void) => {
        state.pendingExit = afterClose
      }),
    }
    return { deps, opened, state }
  }

  it('opens directly when the Settings form is clean and consumes each request exactly once', () => {
    const h = makeDeps(false)
    requestSettingsSection('llm')
    expect(consumePendingSettingsSection(h.deps)).toBe(true)
    expect(consumePendingSettingsSection(h.deps)).toBe(false)
    expect(h.opened).toEqual(['llm'])
    expect(h.deps.requestClose).not.toHaveBeenCalled()
  })

  it('keeps the latest requested section when queued before subscription and stops notifying after unsubscribe', () => {
    const h = makeDeps(false)
    const consume = () => consumePendingSettingsSection(h.deps)
    requestSettingsSection('general')
    requestSettingsSection('llm')
    expect(takePendingSettingsSection()).toBe('llm')
    expect(takePendingSettingsSection()).toBeNull()
    resetSettingsSectionRequestsForTest()

    requestSettingsSection('general')
    requestSettingsSection('llm')
    expect(consume()).toBe(true)
    expect(h.opened).toEqual(['llm'])

    const off = subscribeSettingsSectionRequests(consume)
    requestSettingsSection('voice')
    expect(h.opened).toEqual(['llm', 'voice'])
    off()
    requestSettingsSection('llm')
    expect(h.opened).toEqual(['llm', 'voice'])
  })

  it('routes dirty-form navigation through the close guard: proceed opens requested section; cancel keeps edits', () => {
    const proceed = makeDeps(true)
    requestSettingsSection('llm')
    consumePendingSettingsSection(proceed.deps)
    expect(proceed.opened).toEqual([])
    expect(proceed.deps.requestClose).toHaveBeenCalledTimes(1)
    proceed.state.pendingExit?.()
    expect(proceed.opened).toEqual(['llm'])

    const cancel = makeDeps(true)
    requestSettingsSection('llm')
    consumePendingSettingsSection(cancel.deps)
    // User cancels the unsaved-changes prompt: callback never runs, edits intact, request dropped.
    expect(cancel.opened).toEqual([])
    expect(consumePendingSettingsSection(cancel.deps)).toBe(false)
  })
})
