import { afterEach, describe, expect, it, vi } from 'vitest'
import { createViewportWidthSync } from '../../src/kernel/viewport-width-sync.ts'

const makeHost = () => {
  const nodes = new Map([
    ['n-active', { cols: 70, rows: 36, userStopped: false }],
    ['n-bg-70', { cols: 70, rows: 35, userStopped: false }],
    ['n-same', { cols: 130, rows: 34, userStopped: false }],
    ['n-stopped', { cols: 70, rows: 35, userStopped: true }],
  ])
  const lifecycle = { isShuttingDown: false }
  const host = {
    liveNodes: nodes,
    lifecycle,
    convergeViewportCols: vi.fn((id: string, cols: number) => {
      const live = nodes.get(id)
      if (live) live.cols = cols
    }),
  }
  return host
}

describe('createViewportWidthSync', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces settled reports and converges only live nodes with different cols', () => {
    vi.useFakeTimers()
    const host = makeHost()
    const sync = createViewportWidthSync(host, 250)

    sync(80)
    vi.advanceTimersByTime(100)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()
    sync(130)
    vi.advanceTimersByTime(249)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(host.convergeViewportCols).toHaveBeenCalledTimes(2)
    expect(host.convergeViewportCols).toHaveBeenCalledWith('n-active', 130)
    expect(host.convergeViewportCols).toHaveBeenCalledWith('n-bg-70', 130)
    expect(host.convergeViewportCols).not.toHaveBeenCalledWith('n-same', expect.any(Number))
    expect(host.convergeViewportCols).not.toHaveBeenCalledWith('n-stopped', expect.any(Number))
    expect(host.liveNodes.get('n-bg-70')?.rows).toBe(35)
  })

  it('cancels pending convergence on transient (settled=false) frames and converges once after a width storm', () => {
    vi.useFakeTimers()
    const host = makeHost()
    const sync = createViewportWidthSync(host, 250)

    // Reproduces Work-Cloud-Boss panel-toggle storm: 70 -> 66 -> 70 -> 130 -> 123 -> 130.
    sync(130, true)
    vi.advanceTimersByTime(100)
    sync(66, false)
    vi.advanceTimersByTime(300)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    for (const cols of [70, 66, 70, 130, 123, 130]) {
      sync(cols, false)
      vi.advanceTimersByTime(40)
    }
    vi.advanceTimersByTime(500)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()

    sync(130, true)
    vi.advanceTimersByTime(249)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(host.convergeViewportCols).toHaveBeenCalledTimes(2)
    expect(host.convergeViewportCols).toHaveBeenNthCalledWith(1, 'n-active', 130)
    expect(host.convergeViewportCols).toHaveBeenNthCalledWith(2, 'n-bg-70', 130)
  })

  it('skips flushing while shutting down and makes no calls once already converged', () => {
    vi.useFakeTimers()
    const host = makeHost()
    const sync = createViewportWidthSync(host, 250)

    host.lifecycle.isShuttingDown = true
    sync(130)
    vi.advanceTimersByTime(250)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()

    host.lifecycle.isShuttingDown = false
    sync(130)
    vi.advanceTimersByTime(250)
    expect(host.convergeViewportCols).toHaveBeenCalledTimes(2)
    host.convergeViewportCols.mockClear()

    sync(130)
    vi.advanceTimersByTime(250)
    expect(host.convergeViewportCols).not.toHaveBeenCalled()
  })
})
