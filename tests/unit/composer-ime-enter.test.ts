import { describe, expect, it, vi } from 'vitest'
import {
  buildRichComposerHandlers,
  type RichComposerHandlerDeps,
} from '../../src/renderer/src/components/chat/rich-composer-handlers.ts'
import { IME_COMPOSITION_GRACE_MS } from '../../src/renderer/src/components/ime-guard.ts'

const makeHarness = (overrides: Partial<RichComposerHandlerDeps> = {}) => {
  let clock = 1_000
  const resetComposition = () => {
    deps.composingRef.current = false
    deps.composingEnterSeenRef.current = false
    deps.confirmEnterPendingRef.current = false
    deps.lastCompositionEndAtRef.current = null
  }
  const deps: RichComposerHandlerDeps = {
    hostRef: { current: null },
    editable: true,
    disabled: false,
    canSend: true,
    canSendNow: false,
    hasVoicePartial: () => false,
    composingRef: { current: false },
    composingEnterSeenRef: { current: false },
    confirmEnterPendingRef: { current: false },
    lastCompositionEndAtRef: { current: null },
    resetComposition: vi.fn(resetComposition),
    now: () => clock,
    pickerOpen: false,
    items: [],
    activeIndex: 0,
    hovered: null,
    resolveDisplay: () => ({ label: 'x', missing: false }),
    insertSegments: vi.fn(),
    selectMention: vi.fn(),
    setActiveIndex: vi.fn(),
    setDismissed: vi.fn(),
    setTriggerQuery: vi.fn(),
    setHovered: vi.fn(),
    readWire: vi.fn(() => ''),
    publishWire: vi.fn(),
    syncFromDom: vi.fn(),
    syncHeight: vi.fn(),
    updateTrigger: vi.fn(),
    refreshDisplays: vi.fn(),
    onPasteImage: vi.fn(),
    onSend: vi.fn(),
    onSendNow: vi.fn(),
    ...overrides,
  }
  const press = (key: string, native: Record<string, unknown> = {}, shiftKey = false) => {
    const preventDefault = vi.fn()
    const event = {
      key,
      shiftKey,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      nativeEvent: { key, keyCode: key === 'Enter' ? 13 : 0, isComposing: false, ...native },
      preventDefault,
      stopPropagation: vi.fn(),
    } as unknown as Parameters<ReturnType<typeof buildRichComposerHandlers>['onKeyDown']>[0]
    buildRichComposerHandlers(deps).onKeyDown(event)
    return { preventDefault }
  }
  const compositionEvent = {} as Parameters<
    ReturnType<typeof buildRichComposerHandlers>['onCompositionEnd']
  >[0]
  const startComposition = () =>
    buildRichComposerHandlers(deps).onCompositionStart(compositionEvent)
  const endComposition = () => buildRichComposerHandlers(deps).onCompositionEnd(compositionEvent)
  const blur = () => buildRichComposerHandlers(deps).onBlur()
  return {
    deps,
    press,
    startComposition,
    endComposition,
    blur,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

describe('composer Enter right after compositionend', () => {
  it('swallows at most one WebKit late confirming Enter and prevents the stray newline', () => {
    const h = makeHarness()
    h.startComposition()
    h.press('o', { keyCode: 229, isComposing: true })
    h.endComposition()

    h.advance(5)
    const lateConfirm = h.press('Enter')
    expect(lateConfirm.preventDefault).toHaveBeenCalledOnce()
    expect(h.deps.onSend).not.toHaveBeenCalled()

    h.advance(30)
    const sendEnter = h.press('Enter')
    expect(sendEnter.preventDefault).toHaveBeenCalledOnce()
    expect(h.deps.onSend).toHaveBeenCalledOnce()
  })

  it('sends immediately when the IME already consumed Enter during composition', () => {
    const h = makeHarness()
    h.startComposition()
    const confirmDuringComposition = h.press('Enter', { keyCode: 229, isComposing: true })
    expect(confirmDuringComposition.preventDefault).not.toHaveBeenCalled()
    h.endComposition()

    h.advance(20)
    const sendEnter = h.press('Enter')
    expect(sendEnter.preventDefault).toHaveBeenCalledOnce()
    expect(h.deps.onSend).toHaveBeenCalledOnce()
  })

  it('sends after the grace window even when no Enter was seen during composition', () => {
    const h = makeHarness()
    h.startComposition()
    h.endComposition()

    h.advance(IME_COMPOSITION_GRACE_MS)
    const sendEnter = h.press('Enter')
    expect(sendEnter.preventDefault).toHaveBeenCalledOnce()
    expect(h.deps.onSend).toHaveBeenCalledOnce()
    expect(h.deps.confirmEnterPendingRef.current).toBe(false)
  })

  it('still guards Escape within the post-composition grace window', () => {
    const h = makeHarness({ pickerOpen: true })
    h.startComposition()
    h.endComposition()
    vi.mocked(h.deps.setDismissed).mockClear()

    h.advance(10)
    const escapePress = h.press('Escape', { keyCode: 27 })
    expect(escapePress.preventDefault).not.toHaveBeenCalled()
    expect(h.deps.setDismissed).not.toHaveBeenCalled()
  })

  it('lets Shift+Enter insert a newline right after compositionend', () => {
    const h = makeHarness()
    h.startComposition()
    h.endComposition()

    h.advance(10)
    const shiftEnter = h.press('Enter', {}, true)
    expect(shiftEnter.preventDefault).not.toHaveBeenCalled()
    expect(h.deps.onSend).not.toHaveBeenCalled()
  })
})

describe('composer blur mid-composition', () => {
  it('resets composition state and syncs the DOM so Enter sends after refocus', () => {
    const h = makeHarness()
    h.startComposition()
    h.blur()

    expect(h.deps.resetComposition).toHaveBeenCalledOnce()
    expect(h.deps.composingRef.current).toBe(false)
    expect(h.deps.syncFromDom).toHaveBeenCalledOnce()

    h.advance(10)
    h.press('Enter')
    expect(h.deps.onSend).toHaveBeenCalledOnce()
  })

  it('does not sync the DOM on an ordinary blur outside composition', () => {
    const h = makeHarness()
    h.blur()
    expect(h.deps.resetComposition).not.toHaveBeenCalled()
    expect(h.deps.syncFromDom).not.toHaveBeenCalled()
  })
})
