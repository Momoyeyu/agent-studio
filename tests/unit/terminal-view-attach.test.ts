import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalRefs } from '../../src/renderer/src/components/terminal-stream.ts'

const CELL_WIDTH = 8.4
const CELL_HEIGHT = 20.3
const PADDING_X = 26
const PADDING_Y = 22
const SCROLLBAR_WIDTH = 14
const NODE_ID = 'node-stage-size'

const expectedCols = (width: number) =>
  Math.max(2, Math.floor((width - PADDING_X - SCROLLBAR_WIDTH) / CELL_WIDTH))
const expectedRows = (height: number) => Math.max(1, Math.floor((height - PADDING_Y) / CELL_HEIGHT))

const harness = vi.hoisted(() => {
  const stage = { width: 1440, height: 820 }
  const config = { proposeColsOverride: null as number | null }
  const frames = new Map<number, () => void>()
  let nextFrameId = 1
  let resizeObserverCallback: (() => void) | null = null
  let pendingHydration: {
    session: {
      hydrated: boolean
      hydrating: boolean
      term: { resize: (cols: number, rows: number) => void }
    }
    onHydrated: () => void
  } | null = null
  const writeListeners = new Set<() => void>()

  const createSession = (nodeId: string) => {
    const term = {
      cols: 120,
      rows: 32,
      open: vi.fn(),
      onData: vi.fn(),
      resize(cols: number, rows: number) {
        term.cols = cols
        term.rows = rows
      },
      scrollToBottom: vi.fn(),
      scrollToLine: vi.fn(),
      onScroll: () => ({ dispose: () => undefined }),
      onWriteParsed: (listener: () => void) => {
        writeListeners.add(listener)
        return { dispose: () => writeListeners.delete(listener) }
      },
      buffer: { active: { viewportY: 12, baseY: 12 } },
    }
    const fit = {
      proposeDimensions: () =>
        stage.width > 0 && stage.height > 0
          ? {
              cols: config.proposeColsOverride ?? expectedCols(stage.width),
              rows: expectedRows(stage.height),
            }
          : undefined,
      fit: () => {
        const target = fit.proposeDimensions()
        if (target) term.resize(target.cols, target.rows)
      },
    }
    return {
      nodeId,
      term,
      fit,
      host: { isConnected: true },
      webgl: null,
      webglRetries: 0,
      hydrated: false,
      hydrating: false,
      stale: false,
      lastAccess: 0,
      lastSentCols: 0,
      lastSentRows: 0,
      lastSettledReported: true,
      wasAtBottom: true,
      savedViewportY: 0,
      shouldDeferReset: null,
    }
  }

  return {
    stage,
    config,
    frames,
    createSession,
    api: {
      terminalResize: vi.fn(
        async (_nodeId: string, _cols: number, _rows: number, _settled?: boolean) => undefined
      ),
    },
    focusTerminal: vi.fn(),
    attachTerminalInput: vi.fn(),
    observeTerminalComposition: vi.fn(() => () => undefined),
    sendTerminalInput: vi.fn(),
    attachWebgl: vi.fn(async () => undefined),
    detachWebgl: vi.fn(),
    resetForRehydrate: vi.fn((session: { stale: boolean; hydrated: boolean }) => {
      session.stale = false
      session.hydrated = false
    }),
    syncSessionBoot: vi.fn(() => false),
    evictLruSessions: vi.fn(),
    hydrateTerminalSession: vi.fn(
      (opts: {
        session: {
          hydrated: boolean
          hydrating: boolean
          term: { resize: (cols: number, rows: number) => void }
        }
        onHydrated: () => void
      }) => {
        if (opts.session.hydrated || opts.session.hydrating) return
        opts.session.hydrating = true
        pendingHydration = opts
      }
    ),
    setResizeObserverCallback: (cb: () => void) => {
      resizeObserverCallback = cb
    },
    requestFrame: (cb: () => void) => {
      const id = nextFrameId++
      frames.set(id, cb)
      return id
    },
    cancelFrame: (id: number) => {
      frames.delete(id)
    },
    flushFrames() {
      let guard = 0
      while (frames.size > 0 && guard < 80) {
        const batch = [...frames.values()]
        frames.clear()
        for (const cb of batch) cb()
        guard += 1
      }
    },
    triggerLayout() {
      resizeObserverCallback?.()
    },
    emitWrite() {
      for (const listener of writeListeners) listener()
    },
    finishHydration(snapshotCols?: number) {
      const pending = pendingHydration
      if (!pending) throw new Error('no pending hydration')
      pendingHydration = null
      if (snapshotCols && snapshotCols >= 2) pending.session.term.resize(snapshotCols, 32)
      pending.session.hydrating = false
      pending.session.hydrated = true
      pending.onHydrated()
    },
    reset() {
      stage.width = 1440
      stage.height = 820
      config.proposeColsOverride = null
      frames.clear()
      writeListeners.clear()
      resizeObserverCallback = null
      pendingHydration = null
    },
  }
})

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('../../src/renderer/src/components/terminal-session.ts', () => ({
  createTerminalSession: (nodeId: string) => harness.createSession(nodeId),
  evictLruSessions: harness.evictLruSessions,
  resetForRehydrate: harness.resetForRehydrate,
  syncSessionBoot: harness.syncSessionBoot,
}))
vi.mock('../../src/renderer/src/components/terminal-hydration.ts', () => ({
  hydrateTerminalSession: harness.hydrateTerminalSession,
}))
vi.mock('../../src/renderer/src/components/terminal-input.ts', () => ({
  attachTerminalInput: harness.attachTerminalInput,
  focusTerminal: harness.focusTerminal,
  observeTerminalComposition: harness.observeTerminalComposition,
  sendTerminalInput: harness.sendTerminalInput,
}))
vi.mock('../../src/renderer/src/components/terminal-webgl.ts', () => ({
  attachWebgl: harness.attachWebgl,
  detachWebgl: harness.detachWebgl,
}))

import {
  type ActiveTerminalOptions,
  attachActiveTerminal,
} from '../../src/renderer/src/components/terminal-view-attach.ts'
import { clearReadSurface, isNodeVisibleAtBottom } from '../../src/renderer/src/read-state.ts'

const mountHarness = (visible: boolean, previousRefs?: TerminalRefs) => {
  let isVisible = visible
  const container = {
    get clientWidth() {
      return harness.stage.width
    },
    get clientHeight() {
      return harness.stage.height
    },
    // visibility:hidden keeps offsetParent non-null; display:none makes it null.
    get offsetParent() {
      return harness.stage.width > 0 ? ({} as Element) : null
    },
    replaceChildren: vi.fn(),
  }
  const refs: TerminalRefs = previousRefs ?? {
    sessionsRef: { current: new Map() },
    activeIdRef: { current: NODE_ID },
    activeWebglSessionRef: { current: null },
    syncActiveSizeRef: { current: null },
    recoveryStatusRef: { current: null },
    kernelBootIdRef: { current: 'boot-1' },
    hydrateActiveRef: { current: null },
    lruClockRef: { current: 0 },
  }
  refs.activeIdRef.current = NODE_ID
  const options: ActiveTerminalOptions = {
    nodeId: NODE_ID,
    node: null,
    container: container as unknown as HTMLElement,
    refs,
    isVisible: () => isVisible,
    getTarget: () => null,
    getPresets: () => undefined,
    getProjectRootDir: () => null,
  }
  const detach = attachActiveTerminal(options)
  return {
    refs,
    detach,
    setVisible(next: boolean) {
      isVisible = next
      if (next) refs.syncActiveSizeRef.current?.()
      else clearReadSurface(NODE_ID, 'terminal')
    },
  }
}

describe('attachActiveTerminal Stage size sync across Chat and Terminal views', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    harness.reset()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          harness.setResizeObserverCallback(cb)
        }
        observe() {}
        disconnect() {}
      }
    )
    vi.stubGlobal('requestAnimationFrame', harness.requestFrame)
    vi.stubGlobal('cancelAnimationFrame', harness.cancelFrame)
    vi.stubGlobal('document', { body: { style: { cursor: '' } } })
  })

  afterEach(() => {
    clearReadSurface(NODE_ID, 'terminal')
    vi.unstubAllGlobals()
  })

  it('reports real Stage size before hydration and tracks resizes while Chat hides the terminal', () => {
    const view = mountHarness(false)
    const session = view.refs.sessionsRef.current.get(NODE_ID)

    // Before snapshot hydration completes, kernel already knows the real Stage grid (not 120x32).
    expect(harness.api.terminalResize).toHaveBeenCalledTimes(1)
    expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
      NODE_ID,
      expectedCols(1440),
      expectedRows(820),
      true
    )
    expect(harness.focusTerminal).not.toHaveBeenCalled()
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(false)

    harness.finishHydration()
    harness.flushFrames()
    expect(session?.term.cols).toBe(expectedCols(1440))
    expect(session?.term.rows).toBe(expectedRows(820))
    expect(harness.focusTerminal).not.toHaveBeenCalled()
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(false)

    // Sidebar collapse / Diff drawer toggle while staying in Chat view.
    harness.stage.width = 960
    harness.triggerLayout()
    harness.flushFrames()
    expect(session?.term.cols).toBe(expectedCols(960))
    expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
      NODE_ID,
      expectedCols(960),
      expectedRows(820),
      false
    )

    // Switching back to Terminal keeps the exact same grid and claims the read surface.
    view.setVisible(true)
    harness.flushFrames()
    expect(session?.term.cols).toBe(expectedCols(960))
    expect(session?.term.rows).toBe(expectedRows(820))
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(true)

    // Switching back to Chat stops terminal writes/layout from claiming the read surface.
    view.setVisible(false)
    harness.emitWrite()
    harness.triggerLayout()
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(false)
    view.detach()
  })

  it('keeps the live terminal grid in Chat but defers GPU setup to the first reveal', () => {
    const view = mountHarness(false)
    harness.finishHydration()
    view.refs.syncActiveSizeRef.current?.()
    harness.triggerLayout()
    harness.flushFrames()
    expect(harness.attachWebgl).not.toHaveBeenCalled()
    view.setVisible(true)
    expect(harness.attachWebgl).toHaveBeenCalledOnce()
    view.setVisible(false)
    view.setVisible(true)
    harness.flushFrames()
    expect(harness.attachWebgl).toHaveBeenCalledOnce()
    view.detach()
  })

  it('does not initialize GPU resources from a stale hidden viewport callback', () => {
    const view = mountHarness(false)
    const stale = view.refs.syncActiveSizeRef.current
    view.detach()
    view.setVisible(true)
    stale?.()
    expect(harness.attachWebgl).not.toHaveBeenCalled()
  })

  it('skips resize safely under display:none and syncs once layout is measurable', () => {
    harness.stage.width = 0
    harness.stage.height = 0
    const view = mountHarness(true)
    expect(harness.api.terminalResize).not.toHaveBeenCalled()

    harness.stage.width = 1280
    harness.stage.height = 760
    harness.finishHydration()
    harness.flushFrames()
    expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
      NODE_ID,
      expectedCols(1280),
      expectedRows(760),
      true
    )
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(true)
    view.detach()
  })

  it('reports the current Stage width immediately when re-attaching a stale session', () => {
    const first = mountHarness(false)
    harness.finishHydration()
    harness.flushFrames()
    first.detach()

    harness.stage.width = 1600
    const second = mountHarness(true, first.refs)
    const session = second.refs.sessionsRef.current.get(NODE_ID)
    // Stale sessions rehydrate their snapshot, but the PTY gets the new Stage size right away.
    expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
      NODE_ID,
      expectedCols(1600),
      expectedRows(820),
      true
    )
    harness.finishHydration()
    harness.flushFrames()
    expect(session?.term.cols).toBe(expectedCols(1600))
    expect(session?.term.rows).toBe(expectedRows(820))
    second.detach()
  })

  it('fits and syncs the current attach after a hydration started by an earlier detached attach', () => {
    harness.stage.width = 600
    const first = mountHarness(true)
    first.detach()

    harness.stage.width = 1440
    const second = mountHarness(true, first.refs)
    const session = second.refs.sessionsRef.current.get(NODE_ID)
    harness.api.terminalResize.mockClear()

    // Old in-flight hydration finishes at its narrow 70-col serialized snapshot size.
    harness.finishHydration(70)
    expect(session?.hydrating).toBe(true)
    // Its completion must trigger a new request that covers the gap while detached.
    harness.finishHydration(70)
    harness.flushFrames()

    expect(session?.hydrated).toBe(true)
    expect(session?.term.cols).toBe(expectedCols(1440))
    expect(session?.term.rows).toBe(expectedRows(820))
    expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
      NODE_ID,
      expectedCols(1440),
      expectedRows(820),
      true
    )
    second.detach()
  })

  it('re-fits on devicePixelRatio change without container resize and stops listening on detach', () => {
    type ChangeListener = () => void
    const queries = new Map<string, { listeners: Set<ChangeListener>; removed: number }>()
    vi.stubGlobal('devicePixelRatio', 2)
    vi.stubGlobal('matchMedia', (query: string) => {
      let entry = queries.get(query)
      if (!entry) {
        entry = { listeners: new Set(), removed: 0 }
        queries.set(query, entry)
      }
      const listeners = entry.listeners
      return {
        media: query,
        addEventListener: (_type: string, listener: ChangeListener) => {
          listeners.add(listener)
        },
        removeEventListener: (_type: string, listener: ChangeListener) => {
          listeners.delete(listener)
          entry.removed += 1
        },
      }
    })

    const view = mountHarness(true)
    harness.finishHydration()
    harness.flushFrames()
    const session = view.refs.sessionsRef.current.get(NODE_ID)
    expect(session?.term.cols).toBe(expectedCols(1440))

    harness.config.proposeColsOverride = 118
    vi.stubGlobal('devicePixelRatio', 1)
    harness.api.terminalResize.mockClear()
    const entry2x = queries.get('(resolution: 2dppx)')
    expect(entry2x?.listeners.size).toBe(1)
    for (const listener of entry2x?.listeners ?? []) listener()
    harness.flushFrames()

    expect(session?.term.cols).toBe(118)
    expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
      NODE_ID,
      118,
      expectedRows(820),
      false
    )
    expect(queries.get('(resolution: 1dppx)')?.listeners.size).toBe(1)
    expect(entry2x?.listeners.size).toBe(0)

    view.detach()
    expect(queries.get('(resolution: 1dppx)')?.listeners.size).toBe(0)
  })

  it('sends transient frames as unsettled and reports a single settled width after storms and drags', () => {
    vi.useFakeTimers()
    try {
      const view = mountHarness(true)
      harness.finishHydration()
      harness.flushFrames()
      harness.api.terminalResize.mockClear()

      // Reports spacer / Diff drawer Suspense swap storm: 70 -> 66 -> 70 -> 130 -> 123 -> 130.
      for (const cols of [70, 66, 70, 130, 123, 130]) {
        harness.config.proposeColsOverride = cols
        harness.triggerLayout()
        harness.flushFrames()
        vi.advanceTimersByTime(40)
      }
      const transientCalls = harness.api.terminalResize.mock.calls
      expect(transientCalls.length).toBeGreaterThan(0)
      expect(transientCalls.every((call) => call[3] === false)).toBe(true)

      // 40ms elapsed since the last notifyLayout; 259ms more keeps us inside the 300ms quiet window.
      vi.advanceTimersByTime(259)
      harness.flushFrames()
      expect(harness.api.terminalResize.mock.calls.some((call) => call[3] === true)).toBe(false)

      vi.advanceTimersByTime(41)
      harness.flushFrames()
      const settledAfterStorm = harness.api.terminalResize.mock.calls.filter(
        (call) => call[3] === true
      )
      expect(settledAfterStorm).toEqual([[NODE_ID, 130, expectedRows(820), true]])

      // Horizontal divider drag keeps col-resize on body until released.
      harness.api.terminalResize.mockClear()
      document.body.style.cursor = 'col-resize'
      harness.config.proposeColsOverride = 110
      harness.triggerLayout()
      harness.flushFrames()
      vi.advanceTimersByTime(1500)
      harness.flushFrames()
      expect(harness.api.terminalResize).toHaveBeenCalledTimes(1)
      expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
        NODE_ID,
        110,
        expectedRows(820),
        false
      )

      document.body.style.cursor = ''
      vi.advanceTimersByTime(300)
      harness.flushFrames()
      expect(harness.api.terminalResize).toHaveBeenCalledTimes(2)
      expect(harness.api.terminalResize).toHaveBeenLastCalledWith(
        NODE_ID,
        110,
        expectedRows(820),
        true
      )
      view.detach()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
