import { describe, expect, it } from 'vitest'
import {
  computeTerminalGridSize,
  createTerminalResizeSync,
  type TerminalResizeTarget,
} from '../../src/renderer/src/components/terminal-resize.ts'

const CELL_WIDTH = 8.4
const CELL_HEIGHT = 20.3
const PADDING_X = 26
const PADDING_Y = 22
const SCROLLBAR_WIDTH = 14

const readStyle = () => ({
  paddingLeft: '16px',
  paddingRight: '10px',
  paddingTop: '12px',
  paddingBottom: '10px',
})

const expectedCols = (width: number) =>
  Math.floor((width - PADDING_X - SCROLLBAR_WIDTH) / CELL_WIDTH)
const expectedRows = (height: number) => Math.floor((height - PADDING_Y) / CELL_HEIGHT)

const createHarness = (initialWidth = 1200, initialHeight = 700) => {
  const container = { clientWidth: initialWidth, clientHeight: initialHeight }
  const screen = { style: { width: '' } }
  let cellWidth = CELL_WIDTH
  let cellHeight = CELL_HEIGHT
  let throwOnResize = false

  const term = {
    cols: 80,
    rows: 24,
    element: {
      querySelector: (selector: string) => (selector === '.xterm-screen' ? screen : null),
    },
    options: { scrollback: 5000 },
    get dimensions() {
      return { css: { cell: { width: cellWidth, height: cellHeight } } }
    },
    resize(cols: number, rows: number) {
      if (throwOnResize) throw new Error('renderer not ready')
      term.cols = cols
      term.rows = rows
      screen.style.width = `${Math.round(cols * cellWidth)}px`
    },
  } satisfies TerminalResizeTarget

  const frames = new Map<number, () => void>()
  let nextFrameId = 1
  let active = true
  const resizeEvents: Array<{ cols: number; rows: number; force: boolean }> = []

  const sync = createTerminalResizeSync({
    container,
    term,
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
    readStyle,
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
    setCellSize: (width: number, height: number) => {
      cellWidth = width
      cellHeight = height
    },
    setThrowOnResize: (value: boolean) => {
      throwOnResize = value
    },
    setActive: (value: boolean) => {
      active = value
    },
  }
}

describe('computeTerminalGridSize', () => {
  it('computes cols and rows from container, padding, scrollbar, and cell metrics', () => {
    expect(
      computeTerminalGridSize({
        containerWidth: 1200,
        containerHeight: 700,
        cellWidth: CELL_WIDTH,
        cellHeight: CELL_HEIGHT,
        paddingX: PADDING_X,
        paddingY: PADDING_Y,
        scrollbarWidth: SCROLLBAR_WIDTH,
      })
    ).toEqual({ cols: 138, rows: 33 })
  })

  it('returns null until both container and cell dimensions are measurable', () => {
    const base = {
      containerWidth: 1200,
      containerHeight: 700,
      cellWidth: CELL_WIDTH,
      cellHeight: CELL_HEIGHT,
    }
    expect(computeTerminalGridSize({ ...base, cellWidth: 0 })).toBeNull()
    expect(computeTerminalGridSize({ ...base, cellHeight: 0 })).toBeNull()
    expect(computeTerminalGridSize({ ...base, containerWidth: 0 })).toBeNull()
    expect(computeTerminalGridSize({ ...base, containerHeight: 0 })).toBeNull()
  })

  it('clamps very small viewports to xterm minimum dimensions', () => {
    expect(
      computeTerminalGridSize({
        containerWidth: 12,
        containerHeight: 10,
        cellWidth: CELL_WIDTH,
        cellHeight: CELL_HEIGHT,
        paddingX: PADDING_X,
        paddingY: PADDING_Y,
        scrollbarWidth: SCROLLBAR_WIDTH,
      })
    ).toEqual({ cols: 2, rows: 1 })
  })
})

describe('createTerminalResizeSync', () => {
  it('recovers full width after a side panel opens and closes while the first frames are not ready', () => {
    const h = createHarness(1200, 700)

    // Panel opens: container narrows and fits on the first frame.
    h.container.clientWidth = 840
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(840))
    expect(h.frames.size).toBe(0)

    // Panel closes: container is back to 1200px, but the renderer has not measured cells yet
    // (FitAddon.proposeDimensions() would silently return undefined here).
    h.container.clientWidth = 1200
    h.setCellSize(0, 0)
    h.sync.schedule()
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(840))
    expect(h.frames.size).toBe(1)

    // Next frame: cells measured, but renderer throws during resize.
    h.setCellSize(CELL_WIDTH, CELL_HEIGHT)
    h.setThrowOnResize(true)
    expect(h.stepFrame()).toBe(true)
    expect(h.term.cols).toBe(expectedCols(840))
    expect(h.frames.size).toBe(1)

    // Retry frame: renderer ready, grid and screen width expand back to full width.
    h.setThrowOnResize(false)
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

    // Renderer flushes its deferred dimension update.
    h.screen.style.width = `${Math.round(fullCols * CELL_WIDTH)}px`
    expect(h.stepFrame()).toBe(true)
    expect(h.frames.size).toBe(0)
  })

  it('stops retrying after dispose and when the session is no longer active', () => {
    const h = createHarness(1200, 700)
    h.setCellSize(0, 0)
    h.sync.schedule()
    h.sync.dispose()
    expect(h.frames.size).toBe(0)
    h.setCellSize(CELL_WIDTH, CELL_HEIGHT)
    h.sync.schedule()
    expect(h.frames.size).toBe(0)
    expect(h.resizeEvents).toEqual([])

    const h2 = createHarness(1200, 700)
    h2.setCellSize(0, 0)
    h2.sync.schedule()
    h2.setActive(false)
    expect(h2.stepFrame()).toBe(true)
    expect(h2.frames.size).toBe(0)
    expect(h2.resizeEvents).toEqual([])
  })

  it('bounds retries when the renderer never becomes measurable', () => {
    const h = createHarness(1200, 700)
    h.setCellSize(0, 0)
    h.sync.schedule()
    let framesRun = 0
    while (h.stepFrame()) framesRun += 1
    expect(framesRun).toBe(61)
    expect(h.frames.size).toBe(0)
  })
})
