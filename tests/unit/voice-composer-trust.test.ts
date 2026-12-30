import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComposerSegment } from '../../src/renderer/src/components/chat/composer-doc.ts'
import { serializeComposerSegments } from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  insertSegmentsAtRange,
  readHostSegments,
  renderSegmentsToHost,
} from '../../src/renderer/src/components/chat/composer-dom.ts'
import { captureComposerCaret } from '../../src/renderer/src/components/chat/composer-insert-text.ts'
import {
  buildRichComposerHandlers,
  type RichComposerHandlerDeps,
} from '../../src/renderer/src/components/chat/rich-composer-handlers.ts'
import { useVoicePartialHandle } from '../../src/renderer/src/components/chat/use-voice-partial-handle.ts'
import {
  createVoiceInputController,
  type VoiceInputPhase,
} from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import { VOICE_PARTIAL_ATTR } from '../../src/renderer/src/components/chat/voice-provisional-span.ts'
import type { VoiceStateEvent, VoiceTranscript } from '../../src/shared/voice.ts'
import {
  createFakeComposer,
  type FakeElement,
  FakeRange,
  fakeDomGlobals,
} from '../fixtures/fake-composer-dom.ts'

const mocks = vi.hoisted(() => ({
  toast: { info: vi.fn(), error: vi.fn() },
  submitChatDraft: vi.fn(async () => undefined),
}))

const hookSlots = vi.hoisted(() => {
  let slots: Array<{ value: unknown }> = []
  let cursor = 0
  return {
    reset: () => {
      slots = []
      cursor = 0
    },
    render: <T>(fn: () => T): T => {
      cursor = 0
      return fn()
    },
    useMemo: <T>(factory: () => T): T => {
      const index = cursor++
      if (index in slots) return slots[index]?.value as T
      const value = factory()
      slots[index] = { value }
      return value
    },
    useRef: <T>(initial: T): { current: T } => {
      const index = cursor++
      if (index in slots) return slots[index]?.value as { current: T }
      const ref = { current: initial }
      slots[index] = { value: ref }
      return ref
    },
    useState: <T>(initial: T): [T, (next: T) => void] => {
      const index = cursor++
      if (index in slots) return slots[index]?.value as [T, (next: T) => void]
      const entry: [T, (next: T) => void] = [
        initial,
        (next: T) => {
          entry[0] = next
        },
      ]
      slots[index] = { value: entry }
      return entry
    },
  }
})

vi.mock('react', () => ({
  useCallback: <T>(fn: T) => fn,
  useEffect: () => undefined,
  useMemo: hookSlots.useMemo,
  useRef: hookSlots.useRef,
  useState: hookSlots.useState,
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}))

vi.mock('@/ui', () => ({ useToast: () => mocks.toast }))
vi.mock('../../src/renderer/src/api.ts', () => ({ api: {} }))
vi.mock('../../src/renderer/src/llm-settings-store.ts', () => ({
  ensureLlmSettingsLoaded: vi.fn(async () => undefined),
  getLlmSettingsSnapshot: () => ({ voice: { polish_active: false } }),
}))
vi.mock('../../src/renderer/src/chat-store-state.ts', () => ({
  getChatNodeIdentity: () => 'identity',
}))
vi.mock('../../src/renderer/src/store-chat.ts', () => ({ getChatAttachments: () => [] }))
vi.mock('../../src/renderer/src/components/chat/composer-send.ts', () => ({
  submitChatDraft: mocks.submitChatDraft,
}))

// Non-literal specifiers: `tsconfig.node.json` has no `@/ui` alias, so TS must not resolve them.
const voiceInputSpecifier = '../../src/renderer/src/components/chat/use-voice-input.ts'
const voiceInputModule = (await import(voiceInputSpecifier)) as {
  registerVoiceSession: (
    nodeId: string,
    registration: { getPhase: () => VoiceInputPhase; toggle: () => void; discard: () => void }
  ) => () => void
  isVoiceSessionActive: (nodeId: string) => boolean
  discardVoiceSession: (nodeId: string) => void
}
const { discardVoiceSession, isVoiceSessionActive, registerVoiceSession } = voiceInputModule

const actionsSpecifier = '../../src/renderer/src/components/chat/use-chat-composer-actions.ts'
const actionsModule = (await import(actionsSpecifier)) as {
  useChatComposerActions: (options: Record<string, unknown>) => {
    send: () => Promise<void>
    sendNow: () => Promise<void>
  }
}
const { useChatComposerActions } = actionsModule

beforeAll(() => {
  const globals = fakeDomGlobals()
  vi.stubGlobal('Node', globals.Node)
  vi.stubGlobal('NodeFilter', globals.NodeFilter)
  vi.stubGlobal('HTMLElement', globals.HTMLElement)
})

afterAll(() => vi.unstubAllGlobals())

beforeEach(() => vi.clearAllMocks())

const flush = async () => {
  for (let tick = 0; tick < 6; tick += 1) await Promise.resolve()
}

const createDeferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const idleState = (overrides: Partial<VoiceStateEvent> = {}): VoiceStateEvent => ({
  sessionId: null,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  error: null,
  ...overrides,
})

type KeyDownEvent = Parameters<ReturnType<typeof buildRichComposerHandlers>['onKeyDown']>[0]

const enterEvent = (mods: Partial<Record<'metaKey' | 'ctrlKey' | 'shiftKey', boolean>> = {}) => {
  const preventDefault = vi.fn()
  const init = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods }
  return {
    event: {
      key: 'Enter',
      ...init,
      nativeEvent: { key: 'Enter' },
      preventDefault,
    } as unknown as KeyDownEvent,
    preventDefault,
  }
}

/** Wires a real voice controller, the session registry, and the real provisional-span hook. */
const mountComposerVoice = (nodeId: string, draft = '前后') => {
  hookSlots.reset()
  const { doc, host, asHost } = createFakeComposer()
  const insertSegments = (target: HTMLElement, segments: ComposerSegment[]) => {
    insertSegmentsAtRange(target, segments, {
      createChip: () => doc.createElement('span') as never,
    })
  }
  renderSegmentsToHost(asHost, [{ type: 'text', text: draft }], {
    createChip: () => doc.createElement('span') as never,
  })
  const hostRef = { current: asHost as unknown as HTMLDivElement }
  const composingRef = { current: false }
  let listener: ((event: VoiceStateEvent) => void) | null = null
  const bridge = {
    voiceGetState: vi.fn(async () => idleState()),
    voiceStart: vi.fn(async () => ({ sessionId: 'vs-1' })),
    voiceStop: vi.fn(
      async (sessionId: string): Promise<VoiceTranscript> => ({
        sessionId,
        text: '最终',
        durationMs: 800,
        elapsedMs: 50,
      })
    ),
    voiceCancel: vi.fn(async () => undefined),
    onVoiceState: vi.fn((cb: (event: VoiceStateEvent) => void) => {
      listener = cb
      return () => {
        listener = null
      }
    }),
  }
  const caret = () => captureComposerCaret(asHost)
  const render = () =>
    hookSlots.render(() =>
      useVoicePartialHandle(hostRef, true, insertSegments, vi.fn(), vi.fn(), {
        composingRef,
        nodeId,
        onUserRemove: () => discardVoiceSession(nodeId),
      })
    )
  const controller = createVoiceInputController<Range | null>({
    bridge,
    isDisabled: () => false,
    captureCaret: caret,
    insertTranscript: (text, saved) => render().commitVoicePartial(text, saved),
    setPartialText: (text, saved) => render().setVoicePartial(text, saved),
    toast: mocks.toast,
  })
  controller.mount()
  const unregister = registerVoiceSession(nodeId, {
    getPhase: () => controller.getSnapshot().phase,
    toggle: controller.toggle,
    discard: controller.discard,
  })
  const partialSpans = (): FakeElement[] =>
    host.descendants().filter((el) => el.hasAttribute(VOICE_PARTIAL_ATTR))
  const wire = () => serializeComposerSegments(readHostSegments(asHost))
  const caretAt = (offset: number): Range => {
    const first = host.firstChild
    if (!first) throw new Error('missing draft text')
    doc.selection.removeAllRanges()
    doc.selection.addRange(new FakeRange(first, offset))
    return captureComposerCaret(asHost) as Range
  }
  return {
    doc,
    host,
    asHost,
    bridge,
    controller,
    composingRef,
    render,
    partialSpans,
    wire,
    caretAt,
    insertSegments,
    emit: (event: VoiceStateEvent) => listener?.(event),
    dispose: () => {
      unregister()
      controller.dispose()
    },
  }
}

const makeEnterHandlers = (
  nodeId: string,
  voice: ReturnType<ReturnType<typeof mountComposerVoice>['render']>,
  overrides: Partial<RichComposerHandlerDeps> = {}
) => {
  const onSend = vi.fn()
  const onSendNow = vi.fn()
  const onVoiceBlocked = vi.fn()
  const deps = {
    canSend: true,
    canSendNow: true,
    // Same predicate `useRichComposer` passes: phase-driven gate OR a still-mounted span.
    hasVoicePartial: () => isVoiceSessionActive(nodeId) || voice.isPartialVisible(),
    onVoiceBlocked,
    composingRef: { current: false },
    composingEnterSeenRef: { current: false },
    confirmEnterPendingRef: { current: false },
    lastCompositionEndAtRef: { current: null },
    resetComposition: vi.fn(),
    pickerOpen: false,
    items: [],
    onSend,
    onSendNow,
    ...overrides,
  } as unknown as RichComposerHandlerDeps
  return { handlers: buildRichComposerHandlers(deps), onSend, onSendNow, onVoiceBlocked }
}

describe('D1a: Send gating follows voice phase, not provisional DOM span presence', () => {
  it('blocks Enter and Send-now in every non-idle phase even with no span in the DOM', async () => {
    const c = mountComposerVoice('n-phase')
    const { handlers, onSend, onSendNow, onVoiceBlocked } = makeEnterHandlers('n-phase', c.render())
    const expectBlocked = (calls: number) => {
      const plain = enterEvent()
      handlers.onKeyDown(plain.event)
      const sendNow = enterEvent({ metaKey: true })
      handlers.onKeyDown(sendNow.event)
      expect(plain.preventDefault).toHaveBeenCalledTimes(1)
      expect(sendNow.preventDefault).toHaveBeenCalledTimes(1)
      expect(onSend).not.toHaveBeenCalled()
      expect(onSendNow).not.toHaveBeenCalled()
      expect(onVoiceBlocked).toHaveBeenCalledTimes(calls)
    }

    // `starting`: no partial text has arrived yet, so the DOM has zero provisional spans.
    c.controller.toggle()
    expect(c.controller.getSnapshot().phase).toBe('starting')
    expect(c.partialSpans()).toHaveLength(0)
    expectBlocked(2)

    // `recording` before the first partial decode: still no span.
    await flush()
    expect(c.controller.getSnapshot().phase).toBe('recording')
    expect(c.partialSpans()).toHaveLength(0)
    expectBlocked(4)

    // `transcribing` after the user already deleted the span (or none was ever shown).
    c.controller.toggle()
    expect(c.controller.getSnapshot().phase).toBe('transcribing')
    expect(c.partialSpans()).toHaveLength(0)
    expectBlocked(6)

    // Shift+Enter still inserts a newline rather than being swallowed by the gate.
    const newline = enterEvent({ shiftKey: true })
    handlers.onKeyDown(newline.event)
    expect(newline.preventDefault).not.toHaveBeenCalled()

    await flush()
    expect(c.controller.getSnapshot().phase).toBe('idle')
    handlers.onKeyDown(enterEvent().event)
    handlers.onKeyDown(enterEvent({ ctrlKey: true }).event)
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSendNow).toHaveBeenCalledTimes(1)
    c.dispose()
  })

  it('blocks toolbar Send and Send-now on phase alone, and still honours a live span at idle', async () => {
    const c = mountComposerVoice('n-actions')
    const actions = useChatComposerActions({
      node: { id: 'n-actions', task_id: 't-1' },
      preset: undefined,
      projectRootDir: null,
      disabled: false,
      composerRef: { current: { hasVoicePartial: () => c.render().isPartialVisible() } },
    })

    c.controller.toggle()
    expect(c.controller.getSnapshot().phase).toBe('starting')
    expect(c.render().isPartialVisible()).toBe(false)
    await actions.send()
    await actions.sendNow()
    expect(mocks.submitChatDraft).not.toHaveBeenCalled()
    expect(mocks.toast.info).toHaveBeenCalledWith('语音转写中，完成后再发送', {
      replaceKey: 'voice-partial',
    })

    // Idle, but a span is still on screen (e.g. IME-deferred commit): must stay blocked.
    c.controller.discard()
    c.render().setVoicePartial('未提交', c.caretAt(1))
    expect(c.controller.getSnapshot().phase).toBe('idle')
    await actions.send()
    expect(mocks.submitChatDraft).not.toHaveBeenCalled()

    c.render().clearVoicePartial()
    await actions.send()
    expect(mocks.submitChatDraft).toHaveBeenCalledTimes(1)
    c.dispose()
  })
})

describe('D1b: user span deletion drops dictation; editor re-render keeps it', () => {
  it('drops a late voiceStop transcript when the user deleted the span mid-transcribing', async () => {
    const c = mountComposerVoice('n-delete')
    const lateStop = createDeferred<VoiceTranscript>()
    c.bridge.voiceStop.mockReturnValueOnce(lateStop.promise)
    c.caretAt(1)

    c.controller.toggle()
    await flush()
    c.emit(idleState({ sessionId: 'vs-1', status: 'recording', partialText: '临时' }))
    expect(c.partialSpans()).toHaveLength(1)
    expect(c.wire()).toBe('前后')

    c.controller.toggle()
    expect(c.controller.getSnapshot().phase).toBe('transcribing')

    // Backspace/Delete/cut removes the span; `syncFromDom` then runs `detectExternalRemoval`.
    c.partialSpans()[0]?.remove()
    expect(c.render().detectExternalRemoval(c.asHost)).toBe(true)
    expect(c.controller.getSnapshot().phase).toBe('idle')
    expect(isVoiceSessionActive('n-delete')).toBe(false)

    lateStop.resolve({ sessionId: 'vs-1', text: '不该复活', durationMs: 800, elapsedMs: 50 })
    await flush()
    expect(c.wire()).toBe('前后')
    expect(c.partialSpans()).toHaveLength(0)
    expect(mocks.toast.error).not.toHaveBeenCalled()

    const { handlers, onSend } = makeEnterHandlers('n-delete', c.render())
    handlers.onKeyDown(enterEvent().event)
    expect(onSend).toHaveBeenCalledTimes(1)
    c.dispose()
  })

  it('keeps dictation alive across an editor re-render (clear before replaceChildren)', async () => {
    const c = mountComposerVoice('n-rerender', '旧草稿')
    c.caretAt(2)
    c.controller.toggle()
    await flush()
    c.emit(idleState({ sessionId: 'vs-1', status: 'recording', partialText: '临时' }))
    expect(c.partialSpans()).toHaveLength(1)

    // Exactly what `useComposerDocument`'s layout effect does on draft restore / node switch.
    c.render().clearVoicePartial()
    renderSegmentsToHost(c.asHost, [{ type: 'text', text: '恢复草稿' }], {
      createChip: () => c.doc.createElement('span') as never,
    })
    expect(c.render().detectExternalRemoval(c.asHost)).toBe(false)
    expect(c.controller.getSnapshot().phase).toBe('recording')

    c.controller.toggle()
    await flush()
    expect(c.wire()).toContain('最终')
    expect(c.controller.getSnapshot().phase).toBe('idle')
    c.dispose()
  })
})

describe('D1c: IME composition defers voice writes and flushes on end or blur', () => {
  const makeImeHandlers = (c: ReturnType<typeof mountComposerVoice>, syncFromDom: () => void) => {
    const order: string[] = []
    const deps = {
      hostRef: { current: c.asHost as unknown as HTMLDivElement },
      composingRef: c.composingRef,
      composingEnterSeenRef: { current: false },
      confirmEnterPendingRef: { current: false },
      lastCompositionEndAtRef: { current: null },
      resetComposition: () => {
        c.composingRef.current = false
      },
      refreshDisplays: vi.fn(),
      setTriggerQuery: vi.fn(),
      setHovered: vi.fn(),
      syncFromDom: () => {
        order.push('sync')
        syncFromDom()
      },
      syncHeight: vi.fn(),
      updateTrigger: vi.fn(),
      flushVoiceWrites: () => {
        order.push('flush')
        c.render().flushVoiceWrites()
      },
    } as unknown as RichComposerHandlerDeps
    return { handlers: buildRichComposerHandlers(deps), order }
  }

  it('replays a transcript that landed mid-composition on compositionend, after syncFromDom', async () => {
    const c = mountComposerVoice('n-ime-end')
    c.caretAt(1)
    c.controller.toggle()
    await flush()
    c.composingRef.current = true
    c.emit(idleState({ sessionId: 'vs-1', status: 'recording', partialText: '临时' }))
    expect(c.partialSpans()).toHaveLength(0)

    c.controller.toggle()
    await flush()
    expect(c.controller.getSnapshot().phase).toBe('idle')
    expect(c.wire()).toBe('前后')

    const { handlers, order } = makeImeHandlers(c, () => undefined)
    handlers.onCompositionEnd({} as never)
    expect(order).toEqual(['sync', 'flush'])
    expect(c.wire()).toBe('前最终后')
    c.dispose()
  })

  it('does not lose a final transcript when composition ends via blur', async () => {
    const c = mountComposerVoice('n-ime-blur')
    c.caretAt(1)
    c.controller.toggle()
    await flush()
    c.composingRef.current = true
    c.controller.toggle()
    await flush()
    expect(c.wire()).toBe('前后')

    const { handlers, order } = makeImeHandlers(c, () => undefined)
    handlers.onBlur()
    expect(c.composingRef.current).toBe(false)
    expect(order).toEqual(['sync', 'flush'])
    expect(c.wire()).toBe('前最终后')
    c.dispose()
  })
})
