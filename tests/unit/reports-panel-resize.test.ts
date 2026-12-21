import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useReportsPanelResize } from '../../src/renderer/src/hooks/useReportsPanelResize.ts'
import { getReportsStageSpacerWidth, getStageWidth } from '../../src/renderer/src/reports-layout.ts'

const reactHarness = vi.hoisted(() => {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const effects: Array<(() => void) | undefined> = []
  let stateIndex = 0
  let refIndex = 0
  let effectIndex = 0

  return {
    useState(initial: unknown) {
      const index = stateIndex++
      if (states.length <= index) states[index] = initial
      return [states[index], (next: unknown) => (states[index] = next)] as const
    },
    useRef(initial: unknown) {
      const index = refIndex++
      if (!refs[index]) refs[index] = { current: initial }
      return refs[index]
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T): T {
      return fn
    },
    useEffect(effect: () => (() => void) | undefined) {
      const index = effectIndex++
      if (effects.length <= index) effects[index] = effect() ?? undefined
    },
    render<T>(hook: () => T): T {
      stateIndex = 0
      refIndex = 0
      effectIndex = 0
      return hook()
    },
    unmount() {
      for (const dispose of effects) dispose?.()
      states.length = 0
      refs.length = 0
      effects.length = 0
      stateIndex = 0
      refIndex = 0
      effectIndex = 0
    },
  }
})

vi.mock('react', () => ({
  useState: reactHarness.useState,
  useRef: reactHarness.useRef,
  useCallback: reactHarness.useCallback,
  useEffect: reactHarness.useEffect,
}))

describe('useReportsPanelResize', () => {
  let listeners: Map<string, Set<(event: PointerEvent) => void>>
  let overlayOpen: boolean
  let overlayWidth: number
  let dockedWidth: number
  let maxWidth: number
  const setOverlayOpen = vi.fn((open: boolean) => {
    overlayOpen = open
  })
  const setOverlayWidth = vi.fn((width: number) => {
    overlayWidth = width
  })
  const setDockedWidth = vi.fn((width: number) => {
    dockedWidth = width
  })
  const exitOverlay = vi.fn(() => {
    overlayOpen = false
  })

  const emit = (type: string, clientX: number) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn({ clientX } as PointerEvent)
  }

  const startDrag = (startX: number) => {
    const { startResize } = reactHarness.render(() =>
      useReportsPanelResize({
        dockedWidth,
        maxWidth,
        setDockedWidth,
        overlayWidth: Math.min(overlayWidth, maxWidth),
        setOverlayWidth,
        overlayOpen,
        setOverlayOpen,
        exitOverlay,
      })
    )
    startResize({
      preventDefault: () => undefined,
      clientX: startX,
      currentTarget: { closest: () => ({ clientWidth: 1280 }) },
    } as unknown as React.PointerEvent<HTMLDivElement>)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    listeners = new Map()
    overlayOpen = false
    overlayWidth = 880
    dockedWidth = 360
    maxWidth = 1280
    vi.stubGlobal('window', {
      innerWidth: 1600,
      addEventListener: (type: string, fn: (event: PointerEvent) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (event: PointerEvent) => void) => {
        listeners.get(type)?.delete(fn)
      },
    })
    vi.stubGlobal('document', { body: { style: { cursor: '', userSelect: '' } } })
  })

  afterEach(() => {
    reactHarness.unmount()
    vi.unstubAllGlobals()
  })

  it('keeps the pre-drag docked width as the overlay spacer when dragging across 480px in steps', () => {
    const stageWidth = () =>
      getStageWidth({
        workspaceWidth: 1600,
        sidebarWidth: 276,
        reportsOpen: true,
        reportsMode: overlayOpen ? 'overlay' : 'docked',
        dockedWidth,
      })
    const initialStageWidth = stageWidth()

    startDrag(1240)
    for (let i = 1; i <= 12; i += 1) {
      emit('pointermove', 1240 - (420 * i) / 12)
      if (overlayOpen) {
        expect(getReportsStageSpacerWidth(true, 'overlay', dockedWidth)).toBe(360)
        expect(stageWidth()).toBe(initialStageWidth)
      }
    }
    emit('pointerup', 820)

    expect(setOverlayOpen).toHaveBeenCalledWith(true)
    expect(overlayWidth).toBe(780)
    expect(dockedWidth).toBe(360)
    expect(exitOverlay).not.toHaveBeenCalled()
  })

  it('keeps normal docked resizing when releasing below the overlay threshold', () => {
    startDrag(1240)
    emit('pointermove', 1240 - 60)
    emit('pointerup', 1180)
    expect(overlayOpen).toBe(false)
    expect(dockedWidth).toBe(420)
    expect(setOverlayOpen).not.toHaveBeenCalled()
  })

  it('preserves a custom docked width across overlay entry and drag-snap exit', () => {
    dockedWidth = 420
    startDrag(1180)
    emit('pointermove', 1180 - 300)
    emit('pointerup', 880)
    expect(overlayOpen).toBe(true)
    expect(dockedWidth).toBe(420)

    reactHarness.unmount()
    startDrag(580)
    emit('pointermove', 580 + 400)
    emit('pointerup', 980)
    expect(exitOverlay).toHaveBeenCalledTimes(1)
    expect(dockedWidth).toBe(420)
  })

  it('drags from the rendered width and stops at the measured 628px stage edge', () => {
    overlayOpen = true
    maxWidth = 628
    startDrag(100)
    emit('pointermove', 150)
    expect(overlayWidth).toBe(578)
    emit('pointermove', -200)
    expect(overlayWidth).toBe(628)
    emit('pointerup', -200)
    expect(dockedWidth).toBe(360)
    expect(exitOverlay).not.toHaveBeenCalled()
  })
})
