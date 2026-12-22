import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeTerminalReadSurface } from '../../src/renderer/src/components/terminal-read-surface.ts'
import type { TerminalSession } from '../../src/renderer/src/components/terminal-session.ts'
import { clearReadSurface, isNodeVisibleAtBottom } from '../../src/renderer/src/read-state.ts'

const NODE_ID = 'node-read-surface'

const setup = () => {
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 1
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(nextFrame, cb)
    return nextFrame++
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  const listeners: Array<() => void> = []
  const buffer = { viewportY: 10, baseY: 10 }
  const listen = (cb: () => void) => {
    listeners.push(cb)
    return { dispose: () => listeners.splice(listeners.indexOf(cb), 1) }
  }
  const session = {
    nodeId: NODE_ID,
    term: { buffer: { active: buffer }, onScroll: listen, onWriteParsed: listen },
  } as unknown as TerminalSession
  let layoutReads = 0
  const container = {
    get offsetParent() {
      layoutReads++
      return {} as Element
    },
  } as unknown as HTMLElement
  const stop = observeTerminalReadSurface(
    session,
    container,
    () => true,
    () => true
  )
  return {
    buffer,
    stop,
    frames,
    emit: () => {
      for (const cb of [...listeners]) cb()
    },
    flush: () => {
      const pending = [...frames.values()]
      frames.clear()
      for (const cb of pending) cb(0)
    },
    layoutReads: () => layoutReads,
  }
}

describe('observeTerminalReadSurface', () => {
  beforeEach(() => clearReadSurface(NODE_ID, 'terminal'))
  afterEach(() => {
    clearReadSurface(NODE_ID, 'terminal')
    vi.unstubAllGlobals()
  })

  it('coalesces bursts of scroll/write events into one layout read per frame', () => {
    const view = setup()
    expect(view.layoutReads()).toBe(1)
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(true)

    view.buffer.viewportY = 4
    for (let i = 0; i < 50; i++) view.emit()
    expect(view.layoutReads()).toBe(1)
    expect(view.frames.size).toBe(1)

    view.flush()
    expect(view.layoutReads()).toBe(2)
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(false)

    view.buffer.viewportY = 10
    view.emit()
    view.flush()
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(true)
    view.stop()
  })

  it('cancels a pending frame and clears the surface when leaving the node', () => {
    const view = setup()
    view.emit()
    view.stop()
    expect(view.frames.size).toBe(0)
    expect(isNodeVisibleAtBottom(NODE_ID)).toBe(false)
    view.emit()
    expect(view.frames.size).toBe(0)
  })
})
