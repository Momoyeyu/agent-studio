import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComposerCaret } from '../../src/renderer/src/components/chat/composer-handle.ts'
import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import { createVoiceInputController } from '../../src/renderer/src/components/chat/voice-input-controller.ts'
import type { ReferenceTarget } from '../../src/renderer/src/reference-tokens.ts'
import { getChatDraft, setChatDraft } from '../../src/renderer/src/store-chat.ts'
import {
  clearVoicePolishRevert,
  getVoicePolishRevert,
  retainVoicePolishRevert,
  subscribeVoicePolishRevert,
} from '../../src/renderer/src/voice-polish-revert.ts'
import type { VoicePolishResult } from '../../src/shared/voice-polish.ts'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'
import { createHostOrderedVoiceBridge } from './helpers/voice-bridge-fake.ts'

const RAW = '呃 今天开个会吧'
const POLISHED = '今天开个会。'
const FILE_REF: ReferenceTarget = { kind: 'file', path: 'src/index.ts' }

const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve))

const polishedResult = (overrides: Partial<VoicePolishResult> = {}): VoicePolishResult => ({
  request_id: 'r-1',
  text: POLISHED,
  polished: true,
  reason: null,
  elapsed_ms: 10,
  ...overrides,
})

const makeDictationHarness = (nodeId: string, doc = '') => {
  const h = createHeadlessComposer({ nodeId, doc })
  const caretFor = (pos: number): ComposerCaret => ({ nodeId, pos })
  const runDictation = async (caret: ComposerCaret, polished: VoicePolishResult | null) => {
    const { bridge } = createHostOrderedVoiceBridge({ transcript: RAW })
    const controller = createVoiceInputController<ComposerCaret>({
      bridge,
      isDisabled: () => false,
      captureCaret: () => caret,
      setPartialText: (text, c) => h.voice.updatePreview(text, c),
      insertTranscript: (text, c, raw) => h.voice.commitPreview(text, c, raw),
      toast: { info: vi.fn(), error: vi.fn() },
      ...(polished
        ? {
            polish: {
              isPolishActive: async () => true,
              polish: vi.fn(async () => polished),
              cancelPolish: vi.fn(async () => undefined),
            },
          }
        : {}),
      clearRevert: () => clearVoicePolishRevert(nodeId),
    })
    controller.mount()
    controller.toggle()
    await flushMicrotasks()
    controller.toggle()
    await flushMicrotasks()
    await flushMicrotasks()
    return controller
  }
  return { h, caretFor, runDictation }
}

beforeEach(() => {
  for (const id of ['n-1', 'n-2', 'n-send', 'n-mid', 'n-ime', 'n-switch', 'n-blur']) {
    clearVoicePolishRevert(id)
  }
})

describe('voice polish revert store retention (unchanged contract)', () => {
  it('retains only rewritten pairs and notifies subscribers on retain/clear only', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeVoicePolishRevert(listener)
    retainVoicePolishRevert('n-1', RAW, POLISHED)
    retainVoicePolishRevert('n-1', 'same', 'same')
    clearVoicePolishRevert('n-missing')
    expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })
    clearVoicePolishRevert('n-1')
    expect(getVoicePolishRevert('n-1')).toBeNull()
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it('retains the pair after a polished dictation, not when polish returns unpolished or fallback', async () => {
    const kept = makeDictationHarness('n-1', 'note ')
    kept.h.setCaret(5)
    await kept.runDictation(kept.caretFor(5), polishedResult())
    expect(kept.h.text()).toBe(`note ${POLISHED}`)
    expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })

    clearVoicePolishRevert('n-2')
    const fallback = makeDictationHarness('n-2', '')
    await fallback.runDictation(
      fallback.caretFor(0),
      polishedResult({ text: RAW, polished: false, reason: 'timeout' })
    )
    expect(getVoicePolishRevert('n-2')).toBeNull()
    expect(fallback.h.text()).toBe(RAW)
  })

  it('offers revert only after an IME-deferred polished commit actually lands', () => {
    const { h, caretFor } = makeDictationHarness('n-1', '')
    h.startComposition()
    h.voice.commitPreview(POLISHED, caretFor(0), RAW)
    h.voice.clearPreview()
    expect(getVoicePolishRevert('n-1')).toBeNull()
    h.endComposition()
    expect(h.text()).toBe(POLISHED)
    expect(getVoicePolishRevert('n-1')).toEqual({ raw: RAW, polished: POLISHED })
    h.voice.revertPolished(POLISHED, RAW)
    expect(h.text()).toBe(RAW)
  })
})

describe('in-place polished → raw swap on CM6 positions', () => {
  it('swaps back to exact raw text preserving surrounding text and @ reference chips', () => {
    const { h, caretFor } = makeDictationHarness('n-1', '')
    const chip = h.chipToken(FILE_REF)
    const prefix = `前缀 ${chip} `
    h.rawView.dispatch({ changes: { from: 0, insert: prefix } })
    h.voice.commitPreview(POLISHED, caretFor(prefix.length), RAW)
    expect(h.wire()).toBe(`${prefix}${POLISHED}`)
    expect(h.text()).not.toContain('﻿')
    h.voice.revertPolished(POLISHED, RAW)
    expect(h.wire()).toBe(`${prefix}${RAW}`)
    expect(h.wire()).not.toContain(POLISHED)
    // Single undo returns the polished insertion (one isolated edit).
    h.undo()
    expect(h.wire()).toBe(`${prefix}${POLISHED}`)
  })

  it('targets only the inserted dictation among identical text and releases when it is edited or removed', () => {
    const { h, caretFor } = makeDictationHarness('n-mid', POLISHED.repeat(2))
    h.voice.commitPreview(POLISHED, caretFor(POLISHED.length), RAW)
    expect(h.text()).toBe(POLISHED.repeat(3))
    h.voice.revertPolished(POLISHED, RAW)
    expect(h.text()).toBe(`${POLISHED}${RAW}${POLISHED}`)

    clearVoicePolishRevert('n-1')
    const edited = makeDictationHarness('n-1', POLISHED).h
    edited.rawView.dispatch({ changes: { from: 0, to: POLISHED.length, insert: POLISHED } })
    edited.voice.commitPreview(POLISHED, { nodeId: 'n-1', pos: POLISHED.length }, RAW)
    expect(getVoicePolishRevert('n-1')).not.toBeNull()
    // User deletes the inserted copy; an identical original remains at the start.
    edited.rawView.dispatch({ changes: { from: POLISHED.length, to: POLISHED.length * 2 } })
    edited.voice.syncPolishedRetention()
    expect(getVoicePolishRevert('n-1')).toBeNull()
    edited.voice.revertPolished(POLISHED, RAW)
    expect(edited.text()).toBe(POLISHED)

    const alreadyEdited = makeDictationHarness('n-2', '我们明天开个会').h
    alreadyEdited.voice.revertPolished(POLISHED, RAW)
    expect(alreadyEdited.text()).toBe('我们明天开个会')
  })

  it('never rewrites a live provisional preview (previews are view-only, outside the doc)', () => {
    const { h, caretFor } = makeDictationHarness('n-1', '别的草稿')
    h.voice.commitPreview(POLISHED, caretFor(0), RAW)
    h.voice.updatePreview(POLISHED, caretFor(0))
    h.voice.revertPolished(POLISHED, RAW)
    expect(h.text()).toBe(`${RAW}别的草稿`)
    expect(h.hasPreview()).toBe(true)
  })

  it('defers a revert during IME composition (applies after end), flushes on blur, and drops on owner switch', () => {
    const ime = makeDictationHarness('n-ime', '前后')
    ime.h.voice.commitPreview(POLISHED, ime.caretFor(1), RAW)
    ime.h.startComposition()
    ime.h.voice.revertPolished(POLISHED, RAW)
    expect(ime.h.text()).toBe(`前${POLISHED}后`)
    ime.h.endComposition()
    expect(ime.h.text()).toBe(`前${RAW}后`)

    clearVoicePolishRevert('n-blur')
    const blurred = makeDictationHarness('n-blur', '')
    blurred.h.voice.commitPreview(POLISHED, blurred.caretFor(0), RAW)
    blurred.h.startComposition()
    blurred.h.voice.revertPolished(POLISHED, RAW)
    expect(blurred.h.text()).toBe(POLISHED)
    blurred.h.blur()
    expect(blurred.h.text()).toBe(RAW)

    clearVoicePolishRevert('n-switch')
    const switched = makeDictationHarness('n-switch', '')
    switched.h.voice.commitPreview(POLISHED, switched.caretFor(0), RAW)
    switched.h.startComposition()
    switched.h.voice.revertPolished(POLISHED, RAW)
    switched.h.bindOwner('n-other-owner')
    switched.h.endComposition()
    expect(switched.h.text()).toBe(POLISHED)
  })

  it('clears the retained pair when the draft is sent via the real send path', async () => {
    retainVoicePolishRevert('n-send', RAW, POLISHED)
    setChatDraft('n-send', POLISHED)
    expect(getVoicePolishRevert('n-send')).not.toBeNull()
    const sent = await submitChatDraft({
      taskId: 't-1',
      nodeId: 'n-send',
      attachmentIds: [],
      imagePaths: [],
      sendMessage: async () => [{ node_id: 'n-send', name: 'n-send', delivery: 'delivered' }],
    })
    expect(sent).toBe(true)
    expect(getVoicePolishRevert('n-send')).toBeNull()
    expect(getChatDraft('n-send')).toBe('')
  })
})
