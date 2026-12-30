import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CUSHION } from '../../src/renderer/src/components/chat/composer-chip-guard.ts'
import type { ComposerSegment } from '../../src/renderer/src/components/chat/composer-doc.ts'
import { serializeComposerSegments } from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  insertSegmentsAtRange,
  readHostSegments,
  renderSegmentsToHost,
} from '../../src/renderer/src/components/chat/composer-dom.ts'
import {
  buildRichComposerHandlers,
  type RichComposerHandlerDeps,
} from '../../src/renderer/src/components/chat/rich-composer-handlers.ts'
import { useVoicePartialHandle } from '../../src/renderer/src/components/chat/use-voice-partial-handle.ts'
import {
  CAP_REACHED_TOAST,
  createVoiceInputController,
} from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import { VOICE_PARTIAL_ATTR } from '../../src/renderer/src/components/chat/voice-provisional-span.ts'
import {
  type ReferenceTarget,
  referenceDataAttributes,
} from '../../src/renderer/src/reference-tokens.ts'
import type { VoicePolishResult } from '../../src/shared/voice-polish.ts'
import {
  createFakeComposer,
  type FakeElement,
  fakeDomGlobals,
} from '../fixtures/fake-composer-dom.ts'
import {
  createHostOrderedVoiceBridge,
  idleVoiceState as idleState,
} from './helpers/voice-bridge-fake.ts'

const mocks = vi.hoisted(() => ({
  toast: { info: vi.fn(), error: vi.fn() },
  api: { releaseClipboardImage: vi.fn(async () => true), onEvent: () => () => undefined },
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
vi.mock('../../src/renderer/src/api.ts', () => ({ api: mocks.api }))
vi.mock('../../src/renderer/src/bridge/runtime.ts', () => ({
  onKernelReconnect: () => () => undefined,
}))

import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import { getChatDraft, setChatDraft } from '../../src/renderer/src/store-chat.ts'
import {
  clearVoicePolishRevert,
  getVoicePolishRevert,
  retainVoicePolishRevert,
  subscribeVoicePolishRevert,
} from '../../src/renderer/src/voice-polish-revert.ts'

const RAW = '呃那个我们明天开个会'
const POLISHED = '我们明天开个会。'
const FILE_REF: ReferenceTarget = { kind: 'file', path: 'src/app.ts' }

beforeAll(() => {
  const globals = fakeDomGlobals()
  vi.stubGlobal('Node', globals.Node)
  vi.stubGlobal('NodeFilter', globals.NodeFilter)
  vi.stubGlobal('HTMLElement', globals.HTMLElement)
})

afterAll(() => vi.unstubAllGlobals())

beforeEach(() => {
  vi.clearAllMocks()
  clearVoicePolishRevert('n-1')
  clearVoicePolishRevert('n-2')
})

const flush = async (ticks = 10) => {
  for (let tick = 0; tick < ticks; tick += 1) await Promise.resolve()
}

const polishedResult = (text: string, polished = true): VoicePolishResult => ({
  request_id: 'req-1',
  text,
  polished,
  reason: polished ? null : 'server_error',
  elapsed_ms: 40,
})

/** Mounts `useVoicePartialHandle` against the fake composer DOM so revert runs its real DOM replacement. */
const mountRevertComposer = (
  nodeId: string,
  segments: ComposerSegment[],
  onUserRemove = vi.fn()
) => {
  hookSlots.reset()
  const { doc, host, asHost } = createFakeComposer()
  const createChip = (target: ReferenceTarget) => {
    const chip = doc.createElement('span')
    chip.contentEditable = 'false'
    for (const [name, value] of Object.entries(referenceDataAttributes(target))) {
      chip.setAttribute(name, value)
    }
    return chip as unknown as HTMLSpanElement
  }
  renderSegmentsToHost(asHost, segments, { createChip })
  const insertSegments = (target: HTMLElement, next: ComposerSegment[]) =>
    insertSegmentsAtRange(target, next, { createChip })
  const onReplaced = vi.fn()
  const hostRef = { current: asHost as unknown as HTMLDivElement }
  const composingRef = { current: false }
  let activeNodeId = nodeId
  const render = () =>
    hookSlots.render(() =>
      useVoicePartialHandle(hostRef, true, insertSegments, vi.fn(), vi.fn(), {
        composingRef,
        nodeId: activeNodeId,
        onUserRemove,
        onReplaced,
      })
    )
  const handlers = (syncFromDom = vi.fn()) =>
    buildRichComposerHandlers({
      hostRef,
      composingRef,
      composingEnterSeenRef: { current: false },
      confirmEnterPendingRef: { current: false },
      lastCompositionEndAtRef: { current: null },
      resetComposition: () => {
        composingRef.current = false
      },
      refreshDisplays: vi.fn(),
      setTriggerQuery: vi.fn(),
      setHovered: vi.fn(),
      syncFromDom,
      syncHeight: vi.fn(),
      updateTrigger: vi.fn(),
      flushVoiceWrites: () => render().flushVoiceWrites(),
    } as unknown as RichComposerHandlerDeps)
  return {
    doc,
    host: host as unknown as FakeElement,
    asHost,
    composingRef,
    render,
    handlers,
    commitAt: (index: number, offset: number) => {
      const range = doc.createRange()
      range.setStart(host.childNodes[index]!, offset)
      range.collapse(true)
      render().commitVoicePartial(POLISHED, range as unknown as Range, RAW)
    },
    onReplaced,
    onUserRemove,
    setNodeId: (next: string) => {
      activeNodeId = next
    },
    wire: () => serializeComposerSegments(readHostSegments(asHost)),
    segments: () => readHostSegments(asHost),
  }
}

const mountPolishController = (
  nodeId: string,
  polishResult: VoicePolishResult | Error,
  transcript = RAW,
  options: { capReached?: boolean } = {}
) => {
  const { bridge, emit } = createHostOrderedVoiceBridge({
    transcript,
    durationMs: 600,
    elapsedMs: 40,
    capReached: options.capReached ?? false,
  })
  const inserted: string[] = []
  const composer = mountRevertComposer(nodeId, [])
  const polish = vi.fn(async () => {
    if (polishResult instanceof Error) throw polishResult
    return polishResult
  })
  const controller = createVoiceInputController<null>({
    bridge,
    isDisabled: () => false,
    captureCaret: () => null,
    insertTranscript: (text, caret, raw) => {
      inserted.push(text)
      composer.render().commitVoicePartial(text, caret, raw)
    },
    setPartialText: vi.fn(),
    toast: mocks.toast,
    polish: {
      isPolishActive: vi.fn(async () => true),
      polish,
      cancelPolish: vi.fn(async () => undefined),
      createRequestId: () => 'req-1',
    },
    clearRevert: () => clearVoicePolishRevert(nodeId),
  })
  controller.mount()
  const dictate = async () => {
    controller.toggle()
    await flush(4)
    if (options.capReached) {
      emit(idleState({ sessionId: 'vs-1', status: 'recording', partialText: '', capReached: true }))
    } else {
      emit(idleState({ sessionId: 'vs-1', status: 'recording', partialText: '' }))
      controller.toggle()
    }
    await flush()
  }
  return { controller, dictate, inserted, polish }
}

describe('voice polish revert retention', () => {
  it('retains the raw/polished pair only when polish actually rewrote the transcript', async () => {
    const h = mountPolishController('n-1', polishedResult(POLISHED))
    await h.dictate()
    expect(h.inserted).toEqual([POLISHED])
    expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })
    h.controller.dispose()
  })

  it('retains the raw/polished pair when a 2-minute capped transcript is polished', async () => {
    const h = mountPolishController('n-1', polishedResult(POLISHED), RAW, { capReached: true })
    await h.dictate()
    expect(h.inserted).toEqual([POLISHED])
    expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })
    expect(mocks.toast.info).toHaveBeenCalledWith(CAP_REACHED_TOAST)
    h.controller.dispose()
  })

  it.each([
    ['polish returned the raw text unchanged', polishedResult(RAW)],
    ['polish fell back with polished=false', polishedResult('别的文本', false)],
    ['polish rejected', new Error('provider down')],
  ])('retains nothing when %s', async (_label, outcome) => {
    const h = mountPolishController('n-1', outcome)
    await h.dictate()
    expect(h.inserted).toEqual([RAW])
    expect(getVoicePolishRevert('n-1')).toBeNull()
    h.controller.dispose()
  })

  it('retains nothing when polish is skipped', async () => {
    const h = mountPolishController('n-1', polishedResult(POLISHED))
    h.controller.toggle()
    await flush(4)
    h.controller.toggle()
    await flush(4)
    expect(h.controller.getSnapshot().phase).toBe('polishing')
    h.controller.skipPolish()
    await flush()
    expect(h.inserted).toEqual([RAW])
    expect(getVoicePolishRevert('n-1')).toBeNull()
    h.controller.dispose()
  })

  it('clears the pair on next dictation start and on dispose, with no cross-node leak', async () => {
    retainVoicePolishRevert('n-2', '二原文', '二润色')
    const h = mountPolishController('n-1', polishedResult(POLISHED))
    await h.dictate()
    expect(getVoicePolishRevert('n-1')).not.toBeNull()
    expect(getVoicePolishRevert('n-2')).toEqual({ raw: '二原文', polished: '二润色' })

    h.controller.toggle()
    expect(getVoicePolishRevert('n-1')).toBeNull()
    expect(getVoicePolishRevert('n-2')).toEqual({ raw: '二原文', polished: '二润色' })

    retainVoicePolishRevert('n-1', RAW, POLISHED)
    h.controller.dispose()
    expect(getVoicePolishRevert('n-1')).toBeNull()
    expect(getVoicePolishRevert('n-2')).toEqual({ raw: '二原文', polished: '二润色' })
  })

  it('clears the pair when the draft is sent', async () => {
    setChatDraft('n-1', POLISHED)
    retainVoicePolishRevert('n-1', RAW, POLISHED)
    const sendMessage = vi.fn(async () => [{ node_id: 'n-1', delivery: 'delivered' as const }])
    await submitChatDraft({
      taskId: 't-1',
      nodeId: 'n-1',
      attachmentIds: [],
      imagePaths: [],
      sendMessage: sendMessage as never,
    })
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(getChatDraft('n-1')).toBe('')
    expect(getVoicePolishRevert('n-1')).toBeNull()
  })

  it('notifies subscribers on retain and clear, but not when clearing an absent node', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeVoicePolishRevert(listener)
    retainVoicePolishRevert('n-1', RAW, POLISHED)
    clearVoicePolishRevert('n-1')
    clearVoicePolishRevert('n-1')
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })
})

describe('in-place polished → raw swap', () => {
  it('restores exact raw text while preserving surrounding text and @ chips', () => {
    const c = mountRevertComposer('n-1', [
      { type: 'text', text: '前缀  ' },
      { type: 'ref', target: FILE_REF },
      { type: 'text', text: ' 后缀' },
    ])
    c.commitAt(0, 3)
    expect(c.render().revertVoicePolish).toBeTypeOf('function')
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.segments()).toEqual([
      { type: 'text', text: `前缀 ${RAW} ` },
      { type: 'ref', target: FILE_REF },
      { type: 'text', text: ' 后缀' },
    ])
    expect(c.wire()).toContain(RAW)
    expect(c.wire()).not.toContain(POLISHED)
  })

  it('maps around chip cushions inside the text node', () => {
    const c = mountRevertComposer('n-1', [{ type: 'ref', target: FILE_REF }])
    c.render().commitVoicePartial(POLISHED, null, RAW)
    expect(c.wire()).toBe(
      serializeComposerSegments([
        { type: 'ref', target: FILE_REF },
        { type: 'text', text: POLISHED },
      ])
    )
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.segments()).toEqual([
      { type: 'ref', target: FILE_REF },
      { type: 'text', text: RAW },
    ])
    expect(
      c.host.childNodes.some((node) => node.nodeType === 3 && node.data.includes(CUSHION))
    ).toBe(true)
  })

  it('is a safe no-op when the user already edited or deleted the polished text', () => {
    const c = mountRevertComposer('n-1', [{ type: 'text', text: '我们明天开个会' }])
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.wire()).toBe('我们明天开个会')
  })

  it('reverts only the middle dictation when identical text surrounds it', () => {
    const c = mountRevertComposer('n-1', [{ type: 'text', text: POLISHED.repeat(2) }])
    c.commitAt(0, POLISHED.length)
    expect(c.wire()).toBe(POLISHED.repeat(3))
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.wire()).toBe(`${POLISHED}${RAW}${POLISHED}`)
  })

  it('releases the original when an edit removes the insertion, even with a duplicate left', () => {
    const c = mountRevertComposer('n-1', [{ type: 'text', text: POLISHED }])
    c.render().commitVoicePartial(POLISHED, null, RAW)
    expect(getVoicePolishRevert('n-1')).not.toBeNull()
    c.host.childNodes.at(-1)?.remove()
    c.render().detectExternalRemoval(c.asHost)
    expect(getVoicePolishRevert('n-1')).toBeNull()
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.wire()).toBe(POLISHED)
  })

  it('offers revert only after an IME-deferred dictation actually lands', () => {
    const c = mountRevertComposer('n-1', [])
    c.composingRef.current = true
    c.render().commitVoicePartial(POLISHED, null, RAW)
    c.render().clearVoicePartial()
    expect(getVoicePolishRevert('n-1')).toBeNull()
    c.handlers().onCompositionEnd({} as never)
    expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.wire()).toBe(RAW)
  })

  it('never rewrites a live provisional voice span that happens to hold the same text', () => {
    const c = mountRevertComposer('n-1', [{ type: 'text', text: '别的草稿' }])
    const span = c.doc.createElement('span')
    span.setAttribute(VOICE_PARTIAL_ATTR, '')
    span.appendChild(c.doc.createTextNode(POLISHED))
    c.asHost.appendChild(span as unknown as Node)
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(span.textContent).toBe(POLISHED)
    expect(c.wire()).toBe('别的草稿')
  })
})

describe('revert respects IME deferral and D1 span-removal detection', () => {
  it('defers a revert during IME composition and applies it after syncFromDom on compositionend', () => {
    const c = mountRevertComposer('n-1', [{ type: 'text', text: '前后' }])
    c.commitAt(0, 1)
    c.composingRef.current = true
    c.render().revertVoicePolish(POLISHED, RAW)
    expect(c.onReplaced).not.toHaveBeenCalled()
    expect(c.wire()).toBe(`前${POLISHED}后`)

    const syncFromDom = vi.fn()
    c.handlers(syncFromDom).onCompositionEnd({} as never)
    expect(syncFromDom).toHaveBeenCalledTimes(1)
    expect(c.onReplaced).toHaveBeenCalledTimes(1)
    expect(c.wire()).toBe(`前${RAW}后`)
    expect(c.onUserRemove).not.toHaveBeenCalled()
  })

  it('flushes a deferred revert on blur and drops it on node switch', () => {
    const blurred = mountRevertComposer('n-1', [])
    blurred.render().commitVoicePartial(POLISHED, null, RAW)
    blurred.composingRef.current = true
    blurred.render().revertVoicePolish(POLISHED, RAW)
    blurred.handlers().onBlur()
    expect(blurred.wire()).toBe(RAW)
    expect(blurred.onUserRemove).not.toHaveBeenCalled()

    const switched = mountRevertComposer('n-1', [])
    switched.render().commitVoicePartial(POLISHED, null, RAW)
    switched.composingRef.current = true
    switched.render().revertVoicePolish(POLISHED, RAW)
    switched.setNodeId('n-2')
    switched.composingRef.current = false
    switched.render().flushVoiceWrites()
    expect(switched.onReplaced).not.toHaveBeenCalled()
    expect(switched.wire()).toBe(POLISHED)
  })
})
