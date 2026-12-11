import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  observeElementWidth,
  useElementWidth,
} from '../../src/renderer/src/hooks/useElementWidth.ts'

const hookHarness = vi.hoisted(() => {
  let hasState = false
  let storedWidth: number | null = null
  let cleanup: (() => void) | undefined

  return {
    useState: (initial: number | null) => {
      if (!hasState) {
        storedWidth = initial
        hasState = true
      }
      return [
        storedWidth,
        (next: number | null) => {
          storedWidth = next
        },
      ] as const
    },
    useLayoutEffect: (effect: () => undefined | (() => void)) => {
      cleanup?.()
      const dispose = effect()
      cleanup = typeof dispose === 'function' ? dispose : undefined
    },
    unmount() {
      cleanup?.()
      cleanup = undefined
      hasState = false
      storedWidth = null
    },
  }
})

vi.mock('react', () => ({
  useState: hookHarness.useState,
  useLayoutEffect: hookHarness.useLayoutEffect,
}))

type ResizeCallback = (entries: Array<{ contentRect: { width: number } }>) => void

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  observed: Element[] = []
  disconnected = false
  private readonly callback: ResizeCallback

  constructor(callback: ResizeCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }

  observe(element: Element) {
    this.observed.push(element)
  }

  disconnect() {
    this.disconnected = true
    this.observed = []
  }

  emit(width: number) {
    this.callback([{ contentRect: { width } }])
  }

  emitEmpty() {
    this.callback([])
  }
}

const createElement = (): Element => ({ tagName: 'DIV' }) as unknown as Element

beforeEach(() => {
  MockResizeObserver.instances = []
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
})

afterEach(() => {
  hookHarness.unmount()
  vi.unstubAllGlobals()
})

describe('observeElementWidth', () => {
  it('observes the target, reports content-box widths, and disconnects on cleanup', () => {
    const element = createElement()
    const widths: number[] = []
    const stop = observeElementWidth(element, (width) => widths.push(width))

    expect(MockResizeObserver.instances).toHaveLength(1)
    const observer = MockResizeObserver.instances[0]!
    expect(observer.observed).toEqual([element])

    observer.emit(960)
    observer.emit(540)
    observer.emitEmpty()
    expect(widths).toEqual([960, 540])

    stop()
    expect(observer.disconnected).toBe(true)
  })
})

describe('useElementWidth', () => {
  it('returns null before measurement and does not observe a null element', () => {
    expect(useElementWidth(null)).toBeNull()
    expect(MockResizeObserver.instances).toHaveLength(0)

    expect(useElementWidth(createElement())).toBeNull()
    expect(MockResizeObserver.instances).toHaveLength(1)
  })

  it('tracks width changes and disconnects when the element unmounts', () => {
    const element = createElement()
    useElementWidth(element)
    const observer = MockResizeObserver.instances[0]!

    observer.emit(1024)
    expect(useElementWidth(element)).toBe(1024)

    observer.emit(580)
    expect(useElementWidth(element)).toBe(580)

    useElementWidth(null)
    expect(observer.disconnected).toBe(true)
  })
})
