import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canFocusWorkspaceElement,
  focusWorkspaceAfterSettings,
  isPointerSwitchIntent,
  onNodeViewFocusRequest,
  requestNodeViewFocus,
  resolveViewFocusTarget,
  scheduleViewFocus,
  type ViewFocusElement,
} from '../../src/renderer/src/view-focus.ts'

const harness = vi.hoisted(() => {
  const persisted: Record<string, unknown> = { default_node_view: 'chat' }
  return {
    persisted,
    api: {
      getUiSettings: vi.fn(async () => persisted),
      updateUiSettings: vi.fn(async (patch: Record<string, unknown>) => {
        Object.assign(persisted, patch)
        return persisted
      }),
    },
  }
})

vi.mock('react', () => ({
  useCallback: <T>(fn: T) => fn,
  useEffect: () => undefined,
  useSyncExternalStore: (_sub: () => void, get: () => unknown) => get(),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import {
  isViewToggleShortcut,
  nextNodeView,
  nodeViewShortcutLabel,
  useNodeView,
} from '../../src/renderer/src/node-view-store.ts'

const makeTextarea = (overrides: Partial<ViewFocusElement> = {}) => {
  const focus = vi.fn()
  const el: ViewFocusElement = {
    disabled: false,
    focus,
    closest: () => null,
    getClientRects: () => ({ length: 1 }),
    ...overrides,
  }
  return { el, focus }
}

const makeRoot = (matches: Record<string, ViewFocusElement | null>) => ({
  querySelector: (selector: string) => matches[selector] ?? null,
})

const makeFrameQueue = () => {
  let nextId = 1
  const pending = new Map<number, () => void>()
  return {
    requestFrame: (callback: () => void) => {
      const id = nextId++
      pending.set(id, callback)
      return id
    },
    cancelFrame: (id: number) => {
      pending.delete(id)
    },
    flush: () => {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, callback] of batch) callback()
    },
    get size() {
      return pending.size
    },
  }
}

describe('view focus target resolution', () => {
  it('resolves a visible enabled textarea (xterm helper or chat composer)', () => {
    const { el } = makeTextarea()
    expect(resolveViewFocusTarget(makeRoot({ textarea: el }))).toBe(el)
  })

  it('returns null when the root is missing or has no textarea', () => {
    expect(resolveViewFocusTarget(null)).toBeNull()
    expect(resolveViewFocusTarget(undefined)).toBeNull()
    expect(resolveViewFocusTarget(makeRoot({}))).toBeNull()
  })

  it('skips a disabled composer textarea', () => {
    const { el } = makeTextarea({ disabled: true })
    expect(canFocusWorkspaceElement(el)).toBe(false)
    expect(resolveViewFocusTarget(makeRoot({ textarea: el }))).toBeNull()
  })

  it('skips a textarea inside a hidden or aria-hidden container', () => {
    const hidden = makeTextarea({ closest: () => ({}) })
    const ariaHidden = makeTextarea({
      closest: (selector) => (selector.includes('aria-hidden') ? {} : null),
    })
    expect(resolveViewFocusTarget(makeRoot({ textarea: hidden.el }))).toBeNull()
    expect(resolveViewFocusTarget(makeRoot({ textarea: ariaHidden.el }))).toBeNull()
  })

  it('skips a zero-rect textarea and falls back to the composer test id', () => {
    const hiddenPreview = makeTextarea({ getClientRects: () => ({ length: 0 }) })
    const composer = makeTextarea()
    expect(
      resolveViewFocusTarget(
        makeRoot({
          textarea: hiddenPreview.el,
          '[data-testid="chat-composer-input"]': composer.el,
        })
      )
    ).toBe(composer.el)
  })
})

describe('focus after closing settings', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('chooses the visible composer before a laid-out terminal mirror', () => {
    const mirror = makeTextarea()
    const composer = makeTextarea()
    const gear = makeTextarea()
    vi.stubGlobal('document', {
      querySelectorAll: () => [],
      querySelector: (selector: string) =>
        selector.startsWith('[data-workspace-view]')
          ? makeRoot({ textarea: mirror.el, '[data-testid="chat-composer-input"]': composer.el })
          : null,
    })
    focusWorkspaceAfterSettings(gear.el)
    expect(composer.focus).toHaveBeenCalledOnce()
    expect(mirror.focus).not.toHaveBeenCalled()
    expect(gear.focus).not.toHaveBeenCalled()
  })

  it('returns to the settings gear when the selected stage is inert, and leaves a visible modal focused', () => {
    const terminal = makeTextarea({
      closest: (selector) => (selector.includes('[inert]') ? {} : null),
    })
    const gear = makeTextarea()
    let showModal = false
    const popup = { getAttribute: () => 'open' }
    vi.stubGlobal('document', {
      querySelectorAll: () => (showModal ? [popup] : []),
      querySelector: () => makeRoot({ textarea: terminal.el }),
    })
    focusWorkspaceAfterSettings(gear.el)
    expect(gear.focus).toHaveBeenCalledOnce()
    expect(terminal.focus).not.toHaveBeenCalled()
    showModal = true
    focusWorkspaceAfterSettings(gear.el)
    expect(gear.focus).toHaveBeenCalledOnce()
  })
})

describe('view switch input intent', () => {
  it.each([
    ['darwin', '⌘⇧J'],
    ['win32', 'Ctrl+Shift+J'],
  ])('labels the view shortcut for %s', (platform, label) => {
    expect(nodeViewShortcutLabel(platform)).toBe(label)
  })

  it('treats pointer clicks as focus-moving switches', () => {
    expect(isPointerSwitchIntent({ pointerDown: true, keyNavigated: false })).toBe(true)
  })

  it('keeps focus on the switcher for keyboard arrow navigation or Enter/Space', () => {
    expect(isPointerSwitchIntent({ pointerDown: false, keyNavigated: true })).toBe(false)
    expect(isPointerSwitchIntent({ pointerDown: true, keyNavigated: true })).toBe(false)
    expect(isPointerSwitchIntent({ pointerDown: false, keyNavigated: false })).toBe(false)
  })
})

describe('view focus requests from shortcuts', () => {
  beforeEach(() => {
    harness.persisted.default_node_view = 'chat'
    vi.clearAllMocks()
  })

  it('notifies subscribers only while subscribed', () => {
    const listener = vi.fn()
    const unsubscribe = onNodeViewFocusRequest(listener)
    requestNodeViewFocus('terminal')
    expect(listener).toHaveBeenCalledWith('terminal')
    unsubscribe()
    requestNodeViewFocus('chat')
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('emits a focus request when toggling via Cmd/Ctrl+Shift+J', async () => {
    expect(
      isViewToggleShortcut({
        key: 'J',
        code: 'KeyJ',
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
      })
    ).toBe(true)
    const listener = vi.fn()
    const unsubscribe = onNodeViewFocusRequest(listener)
    const expected = nextNodeView(useNodeView().view)
    useNodeView().toggleView()
    expect(harness.api.updateUiSettings).toHaveBeenCalledWith({ default_node_view: expected })
    expect(listener).toHaveBeenCalledWith(expected)
    expect(useNodeView().view).toBe(expected)
    unsubscribe()
  })
})

describe('scheduleViewFocus', () => {
  it('syncs the active terminal and focuses xterm once visible', () => {
    const frames = makeFrameQueue()
    const syncTerminal = vi.fn()
    const { el, focus } = makeTextarea()
    scheduleViewFocus({
      isCurrent: () => true,
      getRoot: () => makeRoot({ textarea: el }),
      syncTerminal,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    expect(focus).not.toHaveBeenCalled()
    frames.flush()
    expect(syncTerminal).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(0)
  })

  it('waits while the target textarea is still hidden or not yet mounted', () => {
    const frames = makeFrameQueue()
    let mounted = false
    const { el, focus } = makeTextarea()
    scheduleViewFocus({
      isCurrent: () => true,
      getRoot: () => (mounted ? makeRoot({ textarea: el }) : makeRoot({})),
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    frames.flush()
    expect(focus).not.toHaveBeenCalled()
    expect(frames.size).toBe(1)
    mounted = true
    frames.flush()
    expect(focus).toHaveBeenCalledTimes(1)
    expect(frames.size).toBe(0)
  })

  it('does not steal focus after the user switches to another node', () => {
    const frames = makeFrameQueue()
    let current = true
    const syncTerminal = vi.fn()
    const { el, focus } = makeTextarea()
    scheduleViewFocus({
      isCurrent: () => current,
      getRoot: () => makeRoot({ textarea: el }),
      syncTerminal,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    current = false
    frames.flush()
    expect(syncTerminal).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    expect(frames.size).toBe(0)
  })

  it('cancels pending frames when superseded or unmounted', () => {
    const frames = makeFrameQueue()
    const { el, focus } = makeTextarea()
    const cancel = scheduleViewFocus({
      isCurrent: () => true,
      getRoot: () => makeRoot({ textarea: el }),
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
    })
    cancel()
    expect(frames.size).toBe(0)
    frames.flush()
    expect(focus).not.toHaveBeenCalled()
  })
})
