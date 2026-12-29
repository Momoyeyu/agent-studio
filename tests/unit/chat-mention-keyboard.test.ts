import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hasOpenChatOverlay } from '../../src/renderer/src/components/chat/composer-action.ts'
import {
  buildMentionSections,
  flattenMentionSections,
} from '../../src/renderer/src/components/chat/mention-items.ts'
import {
  buildRichComposerHandlers,
  needsTrailingSpace,
  type RichComposerHandlerDeps,
} from '../../src/renderer/src/components/chat/rich-composer-handlers.ts'

const items = flattenMentionSections(
  buildMentionSections('', {
    nodes: [
      {
        id: 'n-1',
        taskId: 't',
        name: 'Router A',
        status: 'idle',
        sessionIssue: null,
        exitCode: null,
        lastActiveAt: null,
      },
      {
        id: 'n-2',
        taskId: 't',
        name: 'Dev-Lead',
        status: 'running',
        sessionIssue: null,
        exitCode: null,
        lastActiveAt: null,
      },
    ],
    currentNodeId: 'n-2',
    dirs: [],
    files: [],
    attachments: [],
  })
)

const makeDeps = (overrides: Partial<RichComposerHandlerDeps> = {}): RichComposerHandlerDeps => ({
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
  resetComposition: vi.fn(),
  pickerOpen: false,
  items,
  activeIndex: 0,
  hovered: null,
  resolveDisplay: () => ({ label: 'x', missing: false }),
  insertSegments: vi.fn(),
  selectMention: vi.fn(),
  setActiveIndex: vi.fn(),
  setDismissed: vi.fn(),
  setTriggerQuery: vi.fn(),
  setHovered: vi.fn(),
  readWire: vi.fn(() => 'wire'),
  publishWire: vi.fn(),
  syncFromDom: vi.fn(),
  syncHeight: vi.fn(),
  updateTrigger: vi.fn(),
  refreshDisplays: vi.fn(),
  onPasteImage: vi.fn(),
  onSend: vi.fn(),
  onSendNow: vi.fn(),
  ...overrides,
})

const keyEvent = (
  key: string,
  init: {
    shiftKey?: boolean
    metaKey?: boolean
    ctrlKey?: boolean
    altKey?: boolean
    native?: Record<string, unknown>
  } = {}
) => {
  const preventDefault = vi.fn()
  const stopPropagation = vi.fn()
  const event = {
    key,
    shiftKey: init.shiftKey ?? false,
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    nativeEvent: { key, ...init.native },
    preventDefault,
    stopPropagation,
  } as unknown as Parameters<ReturnType<typeof buildRichComposerHandlers>['onKeyDown']>[0]
  return { event, preventDefault, stopPropagation }
}

const makeHost = () => {
  const anchor = {}
  const range = { commonAncestorContainer: anchor }
  return {
    ownerDocument: {
      getSelection: () => ({ rangeCount: 1, getRangeAt: () => range }),
    },
    contains: (node: unknown) => node === anchor,
  } as unknown as HTMLDivElement
}

const pasteEvent = (init: { items?: { type: string }[]; text?: string; html?: string }) => {
  const preventDefault = vi.fn()
  const data: Record<string, string> = {
    'text/plain': init.text ?? '',
    'text/html': init.html ?? '',
  }
  const event = {
    currentTarget: makeHost(),
    clipboardData: {
      items: init.items ?? [],
      getData: (type: string) => data[type] ?? '',
    },
    preventDefault,
  } as unknown as Parameters<ReturnType<typeof buildRichComposerHandlers>['onPaste']>[0]
  return { event, preventDefault }
}

beforeEach(() => vi.clearAllMocks())

describe('rich composer picker keyboard handling', () => {
  it('dismisses the picker on Escape and keeps it closed through keyup', () => {
    const deps = makeDeps({ pickerOpen: true })
    const handlers = buildRichComposerHandlers(deps)
    const escapePress = keyEvent('Escape')
    handlers.onKeyDown(escapePress.event)
    expect(escapePress.preventDefault).toHaveBeenCalledOnce()
    expect(escapePress.stopPropagation).toHaveBeenCalledOnce()
    expect(deps.setDismissed).toHaveBeenCalledWith(true)
    expect(deps.setTriggerQuery).toHaveBeenCalledWith(null)

    handlers.onKeyUp(escapePress.event)
    expect(deps.updateTrigger).not.toHaveBeenCalled()
  })

  it('wraps ArrowDown and ArrowUp across the candidate list', () => {
    const downDeps = makeDeps({ pickerOpen: true, activeIndex: items.length - 1 })
    const down = buildRichComposerHandlers(downDeps)
    const downEvent = keyEvent('ArrowDown')
    down.onKeyDown(downEvent.event)
    expect(downEvent.preventDefault).toHaveBeenCalledOnce()
    expect(downDeps.setActiveIndex).toHaveBeenCalledWith(0)

    const upDeps = makeDeps({ pickerOpen: true, activeIndex: 0 })
    const up = buildRichComposerHandlers(upDeps)
    up.onKeyDown(keyEvent('ArrowUp').event)
    expect(upDeps.setActiveIndex).toHaveBeenCalledWith(items.length - 1)
  })

  it('selects the active candidate on Enter and Tab without sending the draft', () => {
    for (const key of ['Enter', 'Tab'] as const) {
      const deps = makeDeps({ pickerOpen: true, activeIndex: 1 })
      const handlers = buildRichComposerHandlers(deps)
      const press = keyEvent(key)
      handlers.onKeyDown(press.event)
      expect(press.preventDefault).toHaveBeenCalledOnce()
      expect(deps.selectMention).toHaveBeenCalledWith(items[1])
      expect(deps.onSend).not.toHaveBeenCalled()
    }
  })

  it('leaves Shift+Tab to native focus navigation', () => {
    const deps = makeDeps({ pickerOpen: true })
    const press = keyEvent('Tab', { shiftKey: true })
    buildRichComposerHandlers(deps).onKeyDown(press.event)
    expect(press.preventDefault).not.toHaveBeenCalled()
    expect(deps.selectMention).not.toHaveBeenCalled()
  })

  it('ignores every key during IME composition or keyCode 229 so candidate confirmation never sends', () => {
    const composing = makeDeps({ pickerOpen: true, composingRef: { current: true } })
    const enter = keyEvent('Enter')
    buildRichComposerHandlers(composing).onKeyDown(enter.event)
    expect(enter.preventDefault).not.toHaveBeenCalled()
    expect(composing.onSend).not.toHaveBeenCalled()
    expect(composing.selectMention).not.toHaveBeenCalled()

    const key229 = makeDeps({ pickerOpen: false })
    buildRichComposerHandlers(key229).onKeyDown(
      keyEvent('Enter', { native: { keyCode: 229 } }).event
    )
    expect(key229.onSend).not.toHaveBeenCalled()
  })

  it('sends on Enter when the picker is closed and lets Shift+Enter insert a newline', () => {
    const sendable = makeDeps({ canSend: true })
    const enter = keyEvent('Enter')
    buildRichComposerHandlers(sendable).onKeyDown(enter.event)
    expect(enter.preventDefault).toHaveBeenCalledOnce()
    expect(sendable.onSend).toHaveBeenCalledOnce()

    const blocked = makeDeps({ canSend: false })
    const blockedEnter = keyEvent('Enter')
    buildRichComposerHandlers(blocked).onKeyDown(blockedEnter.event)
    expect(blockedEnter.preventDefault).toHaveBeenCalledOnce()
    expect(blocked.onSend).not.toHaveBeenCalled()

    const shiftDeps = makeDeps()
    const shiftEnter = keyEvent('Enter', { shiftKey: true })
    buildRichComposerHandlers(shiftDeps).onKeyDown(shiftEnter.event)
    expect(shiftEnter.preventDefault).not.toHaveBeenCalled()
    expect(shiftDeps.onSend).not.toHaveBeenCalled()
  })
})

describe('rich composer IME and clipboard contracts', () => {
  it('never mutates the DOM on input mid-composition and reconciles on compositionend', () => {
    const composingRef = { current: true }
    const deps = makeDeps({ composingRef, hostRef: { current: makeHost() } })
    const handlers = buildRichComposerHandlers(deps)
    handlers.onInput()
    expect(deps.publishWire).toHaveBeenCalledWith('wire')
    expect(deps.syncFromDom).not.toHaveBeenCalled()
    expect(deps.updateTrigger).not.toHaveBeenCalled()

    const compositionEvent = {} as Parameters<typeof handlers.onCompositionEnd>[0]
    handlers.onCompositionStart(compositionEvent)
    expect(composingRef.current).toBe(true)
    expect(deps.setDismissed).toHaveBeenCalledWith(true)

    composingRef.current = true
    handlers.onCompositionEnd(compositionEvent)
    expect(composingRef.current).toBe(false)
    expect(deps.lastCompositionEndAtRef.current).toEqual(expect.any(Number))
    expect(deps.refreshDisplays).toHaveBeenCalledOnce()
    expect(deps.syncFromDom).toHaveBeenCalledOnce()
  })

  it('routes image pastes to onPasteImage and never inserts them as text', () => {
    const deps = makeDeps()
    const paste = pasteEvent({ items: [{ type: 'image/png' }] })
    buildRichComposerHandlers(deps).onPaste(paste.event)
    expect(paste.preventDefault).toHaveBeenCalledOnce()
    expect(deps.onPasteImage).toHaveBeenCalledOnce()
    expect(deps.insertSegments).not.toHaveBeenCalled()
  })

  it('always intercepts text paste and strips external HTML down to plain text segments', () => {
    const deps = makeDeps()
    const paste = pasteEvent({
      html: '<div style="color:red"><b>bold</b></div>',
      text: 'bold @worker',
    })
    buildRichComposerHandlers(deps).onPaste(paste.event)
    expect(paste.preventDefault).toHaveBeenCalledOnce()
    expect(deps.insertSegments).toHaveBeenCalledWith(expect.anything(), [
      { type: 'text', text: 'bold @worker' },
    ])
  })

  it('adds a trailing space after an inserted chip only when the next char is not whitespace', () => {
    vi.stubGlobal('Node', { TEXT_NODE: 3 })
    expect(needsTrailingSpace(undefined)).toBe(true)
    expect(
      needsTrailingSpace({ endContainer: { nodeType: 1 }, endOffset: 0 } as unknown as Range)
    ).toBe(true)
    expect(
      needsTrailingSpace({
        endContainer: { nodeType: 3, data: 'ab' },
        endOffset: 2,
      } as unknown as Range)
    ).toBe(true)
    expect(
      needsTrailingSpace({
        endContainer: { nodeType: 3, data: 'a b' },
        endOffset: 1,
      } as unknown as Range)
    ).toBe(false)
    vi.unstubAllGlobals()
  })

  it('recognizes the unified mention popup as an open chat overlay', () => {
    const root = (selector: string) => ({
      querySelector: (candidate: string) => (candidate.includes(selector) ? {} : null),
    })
    expect(hasOpenChatOverlay(root('[data-testid="chat-mention-popup"]'))).toBe(true)
    expect(hasOpenChatOverlay(root('nothing-matches'))).toBe(false)
  })
})
