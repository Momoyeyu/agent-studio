import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface ContainerStub {
  target: EventTarget
  inside: { nodeType: number }
  outside: { nodeType: number }
  doc: { activeElement: unknown }
  element: HTMLElement
}

const createContainer = (): ContainerStub => {
  const target = new EventTarget()
  const inside = { nodeType: 1 }
  const outside = { nodeType: 1 }
  const doc = { activeElement: inside as unknown }
  const element = {
    ownerDocument: doc,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    contains: (candidate: unknown) => candidate === inside,
  } as unknown as HTMLElement
  return { target, inside, outside, doc, element }
}

const focusOut = (relatedTarget: unknown): Event =>
  Object.assign(new Event('focusout'), { relatedTarget })

const loadObserver = async () => {
  vi.resetModules()
  const terminalComposing = vi.fn(async () => undefined)
  vi.doMock('../../src/renderer/src/api.ts', () => ({ api: { terminalComposing } }))
  const { observeTerminalComposition } = await import(
    '../../src/renderer/src/components/terminal-input.ts'
  )
  return { observeTerminalComposition, terminalComposing }
}

describe('observeTerminalComposition', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock('../../src/renderer/src/api.ts')
    vi.restoreAllMocks()
  })

  it('reports composing start/end while the node is active', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const activeIdRef = { current: 'n-1' as string | null }
    const stop = observeTerminalComposition(container.element, 'n-1', activeIdRef)

    container.target.dispatchEvent(new Event('compositionstart'))
    container.target.dispatchEvent(new Event('compositionupdate'))
    container.target.dispatchEvent(new Event('compositionend'))

    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
    ])
    stop()
  })

  it('clears composing when focus leaves the terminal mid-composition without compositionend', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const stop = observeTerminalComposition(container.element, 'n-1', { current: 'n-1' })

    container.target.dispatchEvent(new Event('compositionstart'))
    container.doc.activeElement = container.outside
    container.target.dispatchEvent(focusOut(container.outside))
    // Late blur-commit composition events after focus left must not re-arm composing.
    container.target.dispatchEvent(new Event('compositionupdate'))
    container.target.dispatchEvent(new Event('compositionend'))

    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
    ])
    stop()
  })

  it('keeps composing when focus moves within the terminal container, clears when it leaves', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const stop = observeTerminalComposition(container.element, 'n-1', { current: 'n-1' })

    container.target.dispatchEvent(new Event('compositionstart'))
    container.target.dispatchEvent(focusOut(container.inside))
    expect(terminalComposing.mock.calls).toEqual([['n-1', true]])

    container.doc.activeElement = null
    container.target.dispatchEvent(focusOut(null))
    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
    ])
    stop()
  })

  it('clears composing when relatedTarget is a non-Node EventTarget', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const stop = observeTerminalComposition(container.element, 'n-1', { current: 'n-1' })

    container.target.dispatchEvent(new Event('compositionstart'))
    container.doc.activeElement = null
    expect(() => container.target.dispatchEvent(focusOut(new EventTarget()))).not.toThrow()

    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
    ])
    stop()
  })

  it('clears composing on compositionend even after the active node switched away', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const activeIdRef = { current: 'n-1' as string | null }
    const stop = observeTerminalComposition(container.element, 'n-1', activeIdRef)

    container.target.dispatchEvent(new Event('compositionstart'))
    activeIdRef.current = 'n-2'
    container.target.dispatchEvent(new Event('compositionend'))

    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
    ])
    stop()
  })

  it('ignores composition events for inactive nodes and re-arms on compositionupdate after refocus', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const activeIdRef = { current: 'n-2' as string | null }
    const stop = observeTerminalComposition(container.element, 'n-1', activeIdRef)

    container.target.dispatchEvent(new Event('compositionstart'))
    container.target.dispatchEvent(focusOut(null))
    expect(terminalComposing).not.toHaveBeenCalled()

    activeIdRef.current = 'n-1'
    container.target.dispatchEvent(new Event('compositionupdate'))
    container.doc.activeElement = null
    container.target.dispatchEvent(focusOut(null))
    container.doc.activeElement = container.inside
    container.target.dispatchEvent(new Event('compositionupdate'))

    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
      ['n-1', true],
    ])
    stop()
  })

  it('throttles composing refreshes during long compositions', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const stop = observeTerminalComposition(container.element, 'n-1', { current: 'n-1' })

    container.target.dispatchEvent(new Event('compositionstart'))
    vi.advanceTimersByTime(10_000)
    container.target.dispatchEvent(new Event('compositionupdate'))
    expect(terminalComposing).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(25_000)
    container.target.dispatchEvent(new Event('compositionupdate'))
    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', true],
    ])
    stop()
  })

  it('clears composing and stops listening on cleanup', async () => {
    const { observeTerminalComposition, terminalComposing } = await loadObserver()
    const container = createContainer()
    const stop = observeTerminalComposition(container.element, 'n-1', { current: 'n-1' })

    container.target.dispatchEvent(new Event('compositionstart'))
    stop()
    container.target.dispatchEvent(new Event('compositionstart'))
    container.target.dispatchEvent(new Event('compositionupdate'))
    container.target.dispatchEvent(focusOut(null))

    expect(terminalComposing.mock.calls).toEqual([
      ['n-1', true],
      ['n-1', false],
    ])
  })
})
