import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as { self?: unknown }).self ??= globalThis
})
vi.mock('../../src/renderer/src/api.ts', () => ({ api: {} }))

import type { TerminalSession } from '../../src/renderer/src/components/terminal-session.ts'
import { resyncSessionsAfterReconnect } from '../../src/renderer/src/components/terminal-stream.ts'

const fakeSession = (
  nodeId: string,
  overrides: Partial<{
    hydrated: boolean
    hydrating: boolean
    stale: boolean
    consumedCharOffset: number
  }> = {}
): TerminalSession =>
  ({
    nodeId,
    hydrated: overrides.hydrated ?? true,
    hydrating: overrides.hydrating ?? false,
    stale: overrides.stale ?? false,
    pendingChunks: [{ data: 'queued', endCharOffset: 12 }],
    consumedCharOffset: overrides.consumedCharOffset ?? 10,
    queuedEndOffset: 12,
    writeRafId: null,
    writeChunks: [],
    recoveryResetPending: true,
  }) as unknown as TerminalSession

describe('resyncSessionsAfterReconnect', () => {
  it('rehydrates the active session and marks inactive cached sessions stale', () => {
    const active = fakeSession('n-active')
    const background = fakeSession('n-bg')
    const cold = fakeSession('n-cold', { hydrated: false })
    const sessions = new Map([
      ['n-active', active],
      ['n-bg', background],
      ['n-cold', cold],
    ])
    const hydrateActive = vi.fn()

    resyncSessionsAfterReconnect(sessions, 'n-active', hydrateActive)

    expect(active.hydrated).toBe(false)
    expect(active.stale).toBe(false)
    expect(active.consumedCharOffset).toBe(0)
    expect(active.pendingChunks).toEqual([])
    expect(active.recoveryResetPending).toBe(false)
    expect(hydrateActive).toHaveBeenCalledTimes(1)
    expect(hydrateActive).toHaveBeenCalledWith(active)
    expect(background.stale).toBe(true)
    expect(background.hydrated).toBe(true)
    expect(cold.stale).toBe(false)
  })

  it('defers rehydration via stale when the active session is mid-hydration', () => {
    const active = fakeSession('n-active', { hydrated: false, hydrating: true })
    const hydrateActive = vi.fn()

    resyncSessionsAfterReconnect(new Map([['n-active', active]]), 'n-active', hydrateActive)

    expect(active.stale).toBe(true)
    expect(hydrateActive).not.toHaveBeenCalled()
  })
})
