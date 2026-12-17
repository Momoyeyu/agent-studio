import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createStageLayoutSettleGuard,
  createTerminalResizeSync,
  proposeTerminalSize,
  syncTerminalSize,
  type TerminalResizeTarget,
} from '../../src/renderer/src/components/terminal-resize.ts'

const CELL_WIDTH = 8.4
const CELL_HEIGHT = 20.3
const PADDING_X = 26
const PADDING_Y = 22
const SCROLLBAR_WIDTH = 14

const expectedCols = (width: number) =>
  Math.max(2, Math.floor((width - PADDING_X - SCROLLBAR_WIDTH) / CELL_WIDTH))
const expectedRows = (height: number) => Math.max(1, Math.floor((height - PADDING_Y) / CELL_HEIGHT))

const createHarness = (
  initialWidth = 1200,
  initialHeight = 700,
  onResize?: (cols: number, rows: number, force: boolean) => void
) => {
  const container = { clientWidth: initialWidth, clientHeight: initialHeight }
  const screen = { style: { width: '' } }
  let cellsMeasured = true
  let throwOnFit = false
  let deferScreenPaint = false
  let fitCalls = 0

  const term = {
    cols: 80,
    rows: 24,
    element: {
      querySelector: (selector: string) => (selector === '.xterm-screen' ? screen : null),
    },
    get dimensions() {
      return cellsMeasured ? { css: { cell: { width: CELL_WIDTH } } } : undefined
    },
  }
  const mutableTerm = term as { cols: number; rows: number }

  const fit = {
    proposeDimensions() {
      if (!cellsMeasured) return undefined
      return {
        cols: expectedCols(container.clientWidth),
        rows: expectedRows(container.clientHeight),
      }
    },
    fit() {
      fitCalls += 1
      if (throwOnFit) throw new Error('renderer not ready')
      const target = fit.proposeDimensions()
      if (!target) return
      mutableTerm.cols = target.cols
      mutableTerm.rows = target.rows
      if (!deferScreenPaint) screen.style.width = `${Math.round(target.cols * CELL_WIDTH)}px`
    },
  }

  const frames = new Map<number, () => void>()
  let nextFrameId = 1
  let active = true
  const resizeEvents: Array<{ cols: number; rows: number; force: boolean }> = []

  const sync = createTerminalResizeSync({
    container,
    term: term satisfies TerminalResizeTarget,
    fit,
    isActive: () => active,
    onResize: (cols, rows, force) => {
      if (onResize) onResize(cols, rows, force)
      else resizeEvents.push({ cols, rows, force })
    },
    scheduleFrame: (callback) => {
      const id = nextFrameId++
      frames.set(id, callback)
      return id
    },
    cancelFrame: (id) => {
      frames.delete(id)
    },
  })

  const stepFrame = () => {
    const next = frames.entries().next().value as [number, () => void] | undefined
    if (!next) return false
    frames.delete(next[0])
    next[1]()
    return true
  }

  return {
    container,
    term,
    fit,
    screen,
    frames,
    resizeEvents,
    sync,
    stepFrame,
    fitCalls: () => fitCalls,
    setCellsMeasured: (value: boolean) => {
      cellsMeasured = value
    },
    setThrowOnFit: (value: boolean) => {
      throwOnFit = value
    },
    setDeferScreenPaint: (value: boolean) => {
      deferScreenPaint = value
    },
    setActive: (value: boolean) => {
      active = value
    },
  }
}

describe('syncTerminalSize', () => {
  it('returns null until the container has layout and FitAddon can measure cells', () => {
    const h = createHarness(0, 700)
    expect(
      syncTerminalSize({
        container: h.container,
        term: h.term,
        fit: { proposeDimensions: () => ({ cols: 80, rows: 24 }), fit: () => {} },
      })
    ).toBeNull()

    h.container.clientWidth = 1200
    h.setCellsMeasured(false)
    h.sync.run()
    expect(h.resizeEvents).toEqual([])
  })

  it('proposes and applies Stage dimensions under visibility:hidden while skipping display:none', () => {
    // Chat view keeps layout (clientWidth/clientHeight > 0) with visibility:hidden.
    const chatHidden = createHarness(1440, 820)
    expect(proposeTerminalSize({ container: chatHidden.container, fit: chatHidden.fit })).toEqual({
      cols: expectedCols(1440),
      rows: expectedRows(820),
    })
    chatHidden.sync.run()
    expect(chatHidden.term.cols).toBe(expectedCols(1440))
    expect(chatHidden.term.rows).toBe(expectedRows(820))
    expect(chatHidden.resizeEvents).toEqual([
      { cols: expectedCols(1440), rows: expectedRows(820), force: false },
    ])

    // display:none removes layout (zero client size) and must still be skipped safely.
    const noneHidden = createHarness(0, 0)
    expect(proposeTerminalSize({ container: noneHidden.container, fit: noneHidden.fit })).toBeNull()
    noneHidden.sync.run()
    expect(noneHidden.resizeEvents).toEqual([])
    expect(noneHidden.frames.size).toBe(0)
  })
})

describe('createTerminalResizeSync', () => {
  it('recovers full width after a side panel opens and closes while the first frames are not ready', () => {
    const h = createHarness(1200, 700)

    h.container.clientWidth = 840
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(840))
    expect(h.frames.size).toBe(0)

    h.container.clientWidth = 1200
    h.setCellsMeasured(false)
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(840))
    expect(h.frames.size).toBe(1)

    h.setCellsMeasured(true)
    h.setThrowOnFit(true)
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(840))
    expect(h.resizeEvents).toHaveLength(1)
    expect(h.frames.size).toBe(1)

    h.setThrowOnFit(false)
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(1200))
    expect(h.term.rows).toBe(expectedRows(700))
    expect(Number.parseFloat(h.screen.style.width)).toBe(
      Math.round(expectedCols(1200) * CELL_WIDTH)
    )
    expect(h.frames.size).toBe(0)
    expect(h.resizeEvents).toEqual([
      { cols: expectedCols(840), rows: expectedRows(700), force: false },
      { cols: expectedCols(1200), rows: expectedRows(700), force: false },
    ])
  })

  it('notifies the PTY immediately when cols match even if .xterm-screen paint still lags', () => {
    const h = createHarness(1200, 700)
    const fullCols = expectedCols(1200)
    const fullRows = expectedRows(700)
    h.setDeferScreenPaint(true)
    h.screen.style.width = `${Math.round(expectedCols(560) * CELL_WIDTH)}px`

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(fullCols)
    expect(h.resizeEvents).toEqual([{ cols: fullCols, rows: fullRows, force: false }])
    expect(h.frames.size).toBe(1)

    h.screen.style.width = `${Math.round(fullCols * CELL_WIDTH)}px`
    expect(h.stepFrame()).toBe(true)
    expect(h.frames.size).toBe(0)
    expect(h.resizeEvents).toHaveLength(1)
  })

  it('does not leave the PTY narrow when screen paint stays stale past the retry budget', () => {
    const h = createHarness(1200, 700)
    const fullCols = expectedCols(1200)
    const fullRows = expectedRows(700)
    h.setDeferScreenPaint(true)
    h.screen.style.width = `${Math.round(expectedCols(560) * CELL_WIDTH)}px`

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(fullCols)
    expect(h.resizeEvents).toEqual([{ cols: fullCols, rows: fullRows, force: false }])

    while (h.stepFrame()) {
      // exhaust paint-settle retries while xterm's idle callback is delayed
    }
    expect(h.resizeEvents).toHaveLength(1)

    h.container.clientWidth = 1384
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.resizeEvents.at(-1)).toEqual({
      cols: expectedCols(1384),
      rows: fullRows,
      force: false,
    })
  })

  it('runs fit() on forced sync even when grid dimensions are unchanged', () => {
    const h = createHarness(1200, 700)
    h.term.cols = expectedCols(1200)
    h.term.rows = expectedRows(700)

    h.sync.run(true)
    expect(h.fitCalls()).toBe(1)
    expect(h.resizeEvents).toEqual([
      { cols: expectedCols(1200), rows: expectedRows(700), force: true },
    ])
  })

  it('stops retrying after dispose and when the session is no longer active', () => {
    const h = createHarness(1200, 700)
    h.setCellsMeasured(false)
    h.sync.schedule()
    h.sync.dispose()
    expect(h.frames.size).toBe(0)
    h.setCellsMeasured(true)
    h.sync.schedule()
    expect(h.frames.size).toBe(0)
    expect(h.resizeEvents).toEqual([])

    const h2 = createHarness(1200, 700)
    h2.setCellsMeasured(false)
    h2.sync.schedule()
    h2.setActive(false)
    expect(h2.stepFrame()).toBe(true)
    expect(h2.frames.size).toBe(0)
    expect(h2.resizeEvents).toEqual([])
  })

  it('bounds retries when the renderer never becomes measurable', () => {
    const h = createHarness(1200, 700)
    h.setCellsMeasured(false)
    h.sync.schedule()
    let framesRun = 0
    while (h.stepFrame()) framesRun += 1
    expect(framesRun).toBe(61)
    expect(h.frames.size).toBe(0)
  })

  it('keeps a forced sync pending across hidden periods without burning retries', () => {
    const h = createHarness(1384, 700)
    const fullCols = expectedCols(1384)
    const fullRows = expectedRows(700)

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.resizeEvents).toEqual([{ cols: fullCols, rows: fullRows, force: false }])

    // Node restarts while the terminal is hidden in Chat view: snapshot restores the PTY's
    // default 120x32 grid, and the forced sync runs while the container has zero size.
    h.container.clientWidth = 0
    h.term.cols = 120
    h.term.rows = 32
    h.sync.invalidate()
    h.sync.run(true)
    expect(h.stepFrame()).toBe(false)
    expect(h.resizeEvents).toHaveLength(1)

    // Returning to Terminal must still deliver the preserved forced sync to the kernel.
    h.container.clientWidth = 1384
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(fullCols)
    expect(h.resizeEvents).toEqual([
      { cols: fullCols, rows: fullRows, force: false },
      { cols: fullCols, rows: fullRows, force: true },
    ])
  })

  it('preserves pendingForce when retries exhaust before cells are measurable', () => {
    const h = createHarness(1200, 700)
    h.setCellsMeasured(false)
    h.sync.schedule(true)
    while (h.stepFrame()) {
      // exhaust retries while unmeasurable
    }
    expect(h.resizeEvents).toEqual([])

    h.setCellsMeasured(true)
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.resizeEvents).toEqual([
      { cols: expectedCols(1200), rows: expectedRows(700), force: true },
    ])
  })

  it('deduplicates repeated visible syncs at unchanged dimensions until invalidated', () => {
    const h = createHarness(1200, 700)
    const cols = expectedCols(1200)
    const rows = expectedRows(700)

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.resizeEvents).toEqual([{ cols, rows, force: false }])

    h.sync.invalidate()
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.resizeEvents).toEqual([
      { cols, rows, force: false },
      { cols, rows, force: false },
    ])
  })

  it('resends at unchanged dimensions after a failed resize IPC invalidates the cache', () => {
    const cols = expectedCols(1200)
    const rows = expectedRows(700)
    const sent: Array<{ cols: number; rows: number }> = []
    let failNext = true
    let lastSentCols = 0
    let lastSentRows = 0
    const syncRef: { current: ReturnType<typeof createTerminalResizeSync> | null } = {
      current: null,
    }
    const h = createHarness(1200, 700, (nextCols, nextRows, force) => {
      if (!force && nextCols === lastSentCols && nextRows === lastSentRows) return
      lastSentCols = nextCols
      lastSentRows = nextRows
      if (failNext) {
        failNext = false
        lastSentCols = 0
        lastSentRows = 0
        syncRef.current?.invalidate()
        return
      }
      sent.push({ cols: nextCols, rows: nextRows })
    })
    syncRef.current = h.sync

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(sent).toEqual([])
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(sent).toEqual([{ cols, rows }])
  })
})

describe('createStageLayoutSettleGuard', () => {
  const doc = { body: { style: { cursor: '' } } }

  afterEach(() => {
    doc.body.style.cursor = ''
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('marks layout unsettled during ResizeObserver bursts and settles once after quiet delay', () => {
    vi.useFakeTimers()
    vi.stubGlobal('document', doc)
    const onSettled = vi.fn()
    const guard = createStageLayoutSettleGuard(onSettled, 300)
    expect(guard.isSettled()).toBe(true)

    guard.notifyLayout()
    expect(guard.isSettled()).toBe(false)
    vi.advanceTimersByTime(200)
    guard.notifyLayout()
    vi.advanceTimersByTime(299)
    expect(onSettled).not.toHaveBeenCalled()
    expect(guard.isSettled()).toBe(false)

    vi.advanceTimersByTime(1)
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(guard.isSettled()).toBe(true)
    guard.dispose()
  })

  it('suppresses settling while a sidebar/panel col-resize drag is active and cancels on dispose', () => {
    vi.useFakeTimers()
    vi.stubGlobal('document', doc)
    const onSettled = vi.fn()
    const guard = createStageLayoutSettleGuard(onSettled, 300)

    doc.body.style.cursor = 'col-resize'
    expect(guard.isSettled()).toBe(false)
    guard.notifyLayout()
    vi.advanceTimersByTime(1200)
    expect(onSettled).not.toHaveBeenCalled()
    expect(guard.isSettled()).toBe(false)

    doc.body.style.cursor = ''
    vi.advanceTimersByTime(299)
    expect(onSettled).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(guard.isSettled()).toBe(true)

    guard.notifyLayout()
    guard.dispose()
    vi.advanceTimersByTime(1000)
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
