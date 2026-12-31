import { describe, expect, it, vi } from 'vitest'
import {
  createImeGuardState,
  endImeComposition,
  resetImeComposition,
  startImeComposition,
} from '../../src/renderer/src/components/chat/composer-keymap.ts'
import {
  IME_COMPOSITION_GRACE_MS,
  isImeComposingKey,
} from '../../src/renderer/src/components/ime-guard.ts'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'

describe('composer Enter right after compositionend (CM6 Live Preview editor)', () => {
  it('swallows at most one WebKit late confirming Enter, then sends on the next Enter', () => {
    const h = createHeadlessComposer({ doc: '你好' })
    h.startComposition()
    // Composition ended without an Enter reaching the IME -> WebKit may deliver one late Enter.
    h.endComposition()
    const confirmWithinGrace = h.pressEnter()
    expect(confirmWithinGrace.event.preventDefault).toHaveBeenCalledOnce()
    expect(h.onSend).not.toHaveBeenCalled()

    const sendEnter = h.pressEnter()
    expect(sendEnter.event.preventDefault).toHaveBeenCalledOnce()
    expect(h.onSend).toHaveBeenCalledOnce()
    expect(h.onSendNow).not.toHaveBeenCalled()
  })

  it('sends immediately when the IME already consumed Enter during composition', () => {
    const h = createHeadlessComposer({ doc: 'hi' })
    h.startComposition()
    const duringComposition = h.pressEnter({ isComposing: true, keyCode: 229 })
    expect(duringComposition.event.preventDefault).not.toHaveBeenCalled()
    expect(h.onSend).not.toHaveBeenCalled()
    h.endComposition()
    const afterComposition = h.pressEnter()
    expect(afterComposition.event.preventDefault).toHaveBeenCalledOnce()
    expect(h.onSend).toHaveBeenCalledOnce()
  })

  it('tracks the composition-end timestamp in the IME guard so Escape stays guarded within grace', () => {
    const state = createImeGuardState()
    startImeComposition(state)
    expect(isImeComposingKey({ key: 'Escape' }, { composing: state.composing })).toBe(true)
    endImeComposition(state, 1000)
    expect(state.confirmEnterPending).toBe(true)
    expect(
      isImeComposingKey(
        { key: 'Escape' },
        {
          lastCompositionEndAt: state.lastCompositionEndAt,
          now: 1000 + IME_COMPOSITION_GRACE_MS - 1,
        }
      )
    ).toBe(true)
    expect(
      isImeComposingKey(
        { key: 'Escape' },
        { lastCompositionEndAt: state.lastCompositionEndAt, now: 1000 + IME_COMPOSITION_GRACE_MS }
      )
    ).toBe(false)
    expect(IME_COMPOSITION_GRACE_MS).toBeGreaterThan(0)
  })

  it('does not re-arm or extend the confirm-Enter guard on duplicate compositionend events', () => {
    const state = createImeGuardState()
    startImeComposition(state)
    endImeComposition(state, 1000)
    endImeComposition(state, 2000)
    expect(state.lastCompositionEndAt).toBe(1000)
    expect(state.confirmEnterPending).toBe(true)
    startImeComposition(state)
    resetImeComposition(state)
    endImeComposition(state, 3000)
    expect(state.lastCompositionEndAt).toBeNull()
    expect(state.confirmEnterPending).toBe(false)
  })

  it('inserts a literal newline on Shift+Enter right after compositionend without sending', () => {
    const h = createHeadlessComposer({ doc: 'line' })
    h.setCaret(4)
    h.startComposition()
    h.endComposition()
    const shiftEnter = h.pressEnter({ shiftKey: true })
    expect(shiftEnter.event.preventDefault).toHaveBeenCalledOnce()
    expect(h.text()).toBe('line\n')
    expect(h.onSend).not.toHaveBeenCalled()
  })

  it('resets IME tracking on blur so Enter sends immediately after refocus and late ends do not re-arm', () => {
    const h = createHeadlessComposer({ doc: 'draft' })
    const beforeBlur = h.getComposingSettledCount()
    h.startComposition()
    h.blur()
    expect(h.ime.composing).toBe(false)
    expect(h.ime.lastCompositionEndAt).toBeNull()
    expect(h.ime.confirmEnterPending).toBe(false)
    expect(h.getComposingSettledCount()).toBe(beforeBlur + 1)
    endImeComposition(h.ime)
    expect(h.ime.lastCompositionEndAt).toBeNull()
    expect(h.pressEnter().event.preventDefault).toHaveBeenCalledOnce()
    expect(h.onSend).toHaveBeenCalledOnce()
  })

  it('lets Cmd/Ctrl+Enter send-now inside the grace window without disarming the confirm guard', () => {
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      const h = createHeadlessComposer({ doc: 'go', canSendNow: true })
      h.startComposition()
      h.endComposition()
      const sendNow = h.pressEnter(modifier)
      expect(sendNow.event.preventDefault).toHaveBeenCalledOnce()
      expect(h.onSendNow).toHaveBeenCalledOnce()
      expect(h.onSend).not.toHaveBeenCalled()
      expect(h.ime.confirmEnterPending).toBe(true)
      // The confirm guard stays armed: the next bare Enter is swallowed (not sent).
      h.pressEnter()
      expect(h.onSend).not.toHaveBeenCalled()
    }
  })

  it('leaves Alt+Enter alone and routes plain Enter past it', () => {
    const h = createHeadlessComposer({
      doc: 'x',
      hasMentionTrigger: () => true,
      selectMentionOnEnter: () => true,
    })
    const altEnter = h.pressEnter({ altKey: true })
    expect(altEnter.event.preventDefault).not.toHaveBeenCalled()
    expect(h.onSend).not.toHaveBeenCalled()
    const plain = h.pressEnter()
    expect(plain.event.preventDefault).toHaveBeenCalledOnce()
    expect(h.onSend).not.toHaveBeenCalled()
  })

  it('never sends while disabled/read-only (no newline leaked into DOM) and prioritizes mention selection', () => {
    const disabled = createHeadlessComposer({ doc: 'x', editable: false })
    disabled.pressEnter()
    expect(disabled.onSend).not.toHaveBeenCalled()

    const mention = createHeadlessComposer({
      doc: '@abc',
      hasMentionTrigger: () => true,
      selectMentionOnEnter: () => true,
    })
    const enter = mention.pressEnter()
    expect(enter.event.preventDefault).toHaveBeenCalledOnce()
    expect(mention.onSend).not.toHaveBeenCalled()
  })

  it('routes Escape to the mention popup (stopping propagation) instead of interrupting', () => {
    const h = createHeadlessComposer({
      doc: '@abc',
      hasMentionTrigger: () => true,
    })
    const esc = h.mentionStub.handlePickerKey({
      key: 'Escape',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent)
    expect(esc).toBe(true)
    const noTrigger = createHeadlessComposer({ doc: 'abc' })
    expect(
      noTrigger.mentionStub.handlePickerKey({ key: 'Escape' } as unknown as KeyboardEvent)
    ).toBe(false)
  })

  it('blocks Enter and Send-now when a voice session is active or a preview is visible', () => {
    const active = createHeadlessComposer({ doc: 'text', activeVoiceSession: true })
    active.pressEnter()
    active.pressEnter({ metaKey: true })
    expect(active.onSend).not.toHaveBeenCalled()
    expect(active.onSendNow).not.toHaveBeenCalled()
    expect(active.onVoiceBlocked).toHaveBeenCalledTimes(2)

    const preview = createHeadlessComposer({ doc: 'text' })
    preview.setCaret(4)
    preview.voice.updatePreview('临时', preview.captureCaret(4))
    preview.pressEnter()
    preview.pressEnter({ ctrlKey: true })
    expect(preview.onSend).not.toHaveBeenCalled()
    expect(preview.onSendNow).not.toHaveBeenCalled()
    expect(preview.onVoiceBlocked).toHaveBeenCalledTimes(2)
    // Shift+Enter still inserts a literal newline while dictation is pending.
    preview.pressEnter({ shiftKey: true })
    expect(preview.text()).toBe('text\n')
  })
})
