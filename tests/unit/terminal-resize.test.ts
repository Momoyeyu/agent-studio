import { describe, expect, it } from 'vitest'
import {
  createTerminalResizeSync,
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

const createHarness = (initialWidth = 1200, initialHeight = 700) => {
  const container = { clientWidth: initialWidth, clientHeight: initialHeight }
  const screen = { style: { width: '' } }
  let cellsMeasured = true
  let throwOnFit = false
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
      screen.style.width = `${Math.round(target.cols * CELL_WIDTH)}px`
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
    onResize: (cols, rows, force) => resizeEvents.push({ cols, rows, force }),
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
    setActive: (value: boolean) => {
      active = value
    },
  }
}

describe('syncTerminalSize', () => {
  it('returns null until the container is visible and FitAddon can measure cells', () => {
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

  it('keeps retrying when cols match but .xterm-screen still has the old narrow width', () => {
    const h = createHarness(1200, 700)
    const fullCols = expectedCols(1200)
    h.term.cols = fullCols
    h.term.rows = expectedRows(700)
    h.screen.style.width = `${Math.round(expectedCols(840) * CELL_WIDTH)}px`

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.frames.size).toBe(1)
    expect(h.resizeEvents).toEqual([])

    h.screen.style.width = `${Math.round(fullCols * CELL_WIDTH)}px`
    expect(h.stepFrame()).toBe(true)
    expect(h.frames.size).toBe(0)
    expect(h.resizeEvents).toEqual([{ cols: fullCols, rows: expectedRows(700), force: false }])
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

  it('resyncs at the same width after a hidden-period restart invalidates cached dimensions', () => {
    const h = createHarness(1384, 700)
    const fullCols = expectedCols(1384)
    const fullRows = expectedRows(700)

    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.resizeEvents).toEqual([{ cols: fullCols, rows: fullRows, force: false }])

    // Node restarts while the terminal is hidden in Chat view: snapshot restores the PTY's
    // default 120x32 grid, and the forced sync expires because the container has zero size.
    h.container.clientWidth = 0
    h.term.cols = 120
    h.term.rows = 32
    h.sync.invalidate()
    h.sync.run(true)
    while (h.stepFrame()) {
      // exhaust retries while hidden
    }
    expect(h.resizeEvents).toHaveLength(1)

    // Returning to Terminal at the unchanged container width must still notify the kernel.
    h.container.clientWidth = 1384
    h.sync.invalidate()
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(fullCols)
    expect(h.resizeEvents).toEqual([
      { cols: fullCols, rows: fullRows, force: false },
      { cols: fullCols, rows: fullRows, force: false },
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
})
