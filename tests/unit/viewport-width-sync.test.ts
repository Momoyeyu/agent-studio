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
    resize: vi.fn((id: string, cols: number, rows: number) => {
      const live = nodes.get(id)
      if (live) {
        live.cols = cols
        live.rows = rows
      }
    }),
  }
  return host
}

describe('createViewportWidthSync', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces layout bursts and converges only live nodes with different cols, keeping rows', () => {
    vi.useFakeTimers()
    const host = makeHost()
    const sync = createViewportWidthSync(host, 250)

    sync(80)
    vi.advanceTimersByTime(100)
    expect(host.resize).not.toHaveBeenCalled()
    sync(130)
    vi.advanceTimersByTime(249)
    expect(host.resize).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(host.resize).toHaveBeenCalledTimes(2)
    expect(host.resize).toHaveBeenCalledWith('n-active', 130, 36)
    expect(host.resize).toHaveBeenCalledWith('n-bg-70', 130, 35)
    expect(host.resize).not.toHaveBeenCalledWith('n-same', expect.any(Number), expect.any(Number))
    expect(host.resize).not.toHaveBeenCalledWith(
      'n-stopped',
      expect.any(Number),
      expect.any(Number)
    )
  })

  it('skips flushing while shutting down and makes no calls once already converged', () => {
    vi.useFakeTimers()
    const host = makeHost()
    const sync = createViewportWidthSync(host, 250)

    host.lifecycle.isShuttingDown = true
    sync(130)
    vi.advanceTimersByTime(250)
    expect(host.resize).not.toHaveBeenCalled()

    host.lifecycle.isShuttingDown = false
    sync(130)
    vi.advanceTimersByTime(250)
    expect(host.resize).toHaveBeenCalledTimes(2)
    host.resize.mockClear()

    sync(130)
    vi.advanceTimersByTime(250)
    expect(host.resize).not.toHaveBeenCalled()
  })
})
