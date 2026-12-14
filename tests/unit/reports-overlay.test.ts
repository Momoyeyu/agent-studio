import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useReportsOverlay } from '../../src/renderer/src/hooks/useReportsOverlay.ts'

const hookHarness = vi.hoisted(() => {
  const refs: Array<{ current: unknown }> = []
  const effects: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
  let refIndex = 0
  let effectIndex = 0
  let pending: Array<() => void> = []

  return {
    useRef(initial: unknown) {
      const index = refIndex++
      if (!refs[index]) refs[index] = { current: initial }
      return refs[index]
    },
    useEffect(effect: () => undefined | (() => void), deps?: unknown[]) {
      const index = effectIndex++
      const prev = effects[index]
      if (prev && deps?.every((dep, i) => Object.is(dep, prev.deps?.[i]))) return
      pending.push(() => {
        prev?.cleanup?.()
        const cleanup = effect()
        effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      })
    },
    flush() {
      for (const run of pending) run()
      pending = []
    },
    render<T>(hook: () => T): T {
      refIndex = 0
      effectIndex = 0
      pending = []
      return hook()
    },
    unmount() {
      for (const effect of effects) effect?.cleanup?.()
      refs.length = 0
      effects.length = 0
      refIndex = 0
      effectIndex = 0
      pending = []
    },
  }
})

vi.mock('react', () => ({
  useRef: hookHarness.useRef,
  useEffect: hookHarness.useEffect,
}))

describe('useReportsOverlay', () => {
  let activeElement: unknown
  let hasOpenDialog: boolean
  let listeners: Set<(event: KeyboardEvent) => void>
  let panel: {
    tagName: string
    contains: (el: unknown) => boolean
    focus: ReturnType<typeof vi.fn>
  }
  let headerButton: { tagName: string }
  let xtermTextarea: { tagName: string; parentElement: unknown }

  const renderOverlay = (overlay: boolean, onExitOverlay: () => void) => {
    const ref = hookHarness.render(() => useReportsOverlay({ overlay, onExitOverlay }))
    ref.current = panel as unknown as HTMLElement
    hookHarness.flush()
  }

  const pressKey = (key: string, extra: Record<string, unknown> = {}) => {
    let defaultPrevented = false
    const event = {
      key,
      target: activeElement,
      get defaultPrevented() {
        return defaultPrevented
      },
      preventDefault() {
        defaultPrevented = true
      },
      ...extra,
    } as unknown as KeyboardEvent
    for (const listener of [...listeners]) listener(event)
    return { defaultPrevented }
  }

  beforeEach(() => {
    hasOpenDialog = false
    listeners = new Set()
    headerButton = { tagName: 'BUTTON' }
    xtermTextarea = {
      tagName: 'TEXTAREA',
      parentElement: {
        tagName: 'DIV',
        closest: (selector: string) => (selector.includes('.xterm') ? {} : null),
      },
    }
    activeElement = xtermTextarea
    panel = {
      tagName: 'ASIDE',
      contains: (el) => el === panel || el === headerButton,
      focus: vi.fn(() => {
        activeElement = panel
      }),
    }
    vi.stubGlobal('document', {
      get activeElement() {
        return activeElement
      },
      querySelector: () => (hasOpenDialog ? {} : null),
    })
    vi.stubGlobal('window', {
      addEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => listeners.add(fn),
      removeEventListener: (_type: string, fn: (event: KeyboardEvent) => void) =>
        listeners.delete(fn),
    })
  })

  afterEach(() => {
    hookHarness.unmount()
    vi.unstubAllGlobals()
  })

  it('moves focus from xterm into the drawer on entry so Escape closes it without reaching the PTY', () => {
    const onExitOverlay = vi.fn()
    renderOverlay(false, onExitOverlay)
    expect(panel.focus).not.toHaveBeenCalled()

    renderOverlay(true, onExitOverlay)
    expect(panel.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(activeElement).toBe(panel)

    const esc = pressKey('Escape')
    expect(onExitOverlay).toHaveBeenCalledTimes(1)
    expect(esc.defaultPrevented).toBe(true)
  })

  it('keeps focus on controls already inside the panel and refocuses on re-entry', () => {
    const onExitOverlay = vi.fn()
    activeElement = headerButton
    renderOverlay(false, onExitOverlay)
    renderOverlay(true, onExitOverlay)
    expect(panel.focus).not.toHaveBeenCalled()
    expect(pressKey('Escape').defaultPrevented).toBe(true)
    expect(onExitOverlay).toHaveBeenCalledTimes(1)

    renderOverlay(false, onExitOverlay)
    expect(listeners.size).toBe(0)
    activeElement = xtermTextarea
    renderOverlay(true, onExitOverlay)
    expect(panel.focus).toHaveBeenCalledTimes(1)
  })

  it('does not steal focus back when the user clicks into the terminal while staying in overlay', () => {
    const onExitOverlay = vi.fn()
    renderOverlay(false, onExitOverlay)
    renderOverlay(true, onExitOverlay)
    expect(panel.focus).toHaveBeenCalledTimes(1)

    activeElement = xtermTextarea
    renderOverlay(true, onExitOverlay)
    expect(panel.focus).toHaveBeenCalledTimes(1)
  })

  it('ignores Escape while a dialog is open or during IME composition', () => {
    const onExitOverlay = vi.fn()
    renderOverlay(true, onExitOverlay)

    expect(pressKey('Escape', { isComposing: true }).defaultPrevented).toBe(false)
    expect(pressKey('Escape', { keyCode: 229 }).defaultPrevented).toBe(false)
    expect(pressKey('a').defaultPrevented).toBe(false)
    hasOpenDialog = true
    expect(pressKey('Escape').defaultPrevented).toBe(false)
    expect(onExitOverlay).not.toHaveBeenCalled()
  })
})
