import { Compartment } from '@codemirror/state'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  buildExternalDraftDispatch,
  buildNodeSwitchDispatch,
} from '../../src/renderer/src/components/chat/composer-editor-bindings.ts'
import { clearVoicePolishRevert } from '../../src/renderer/src/voice-polish-revert.ts'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'

const NODE_REF = { kind: 'node', nodeId: 'n-peer', fallbackName: 'peer' } as const

describe('CM6 provisional voice preview, commit/cancel, and IME deferral', () => {
  beforeEach(() => clearVoicePolishRevert('n-headless'))

  it('streams previews as view-only decorations without touching the doc, caret, or history', () => {
    const h = createHeadlessComposer({ doc: 'say ' })
    h.setCaret(4)
    const caret = h.captureCaret(4)
    h.voice.updatePreview('临', caret)
    h.setCaret(4)
    h.voice.updatePreview('临时语', caret)
    expect(h.text()).toBe('say ')
    expect(h.wire()).toBe('say ')
    expect(h.hasPreview()).toBe(true)
    expect(h.view.state.selection.main.head).toBe(4)

    // User keeps typing after the preview; preview stays anchored before their typing.
    h.type(' hello')
    expect(h.text()).toBe('say  hello')
    h.voice.updatePreview('临时语音', caret)
    h.voice.commitPreview('最终文本', caret)
    expect(h.text()).toBe('say 最终文本 hello')
    expect(h.wire()).toBe('say 最终文本 hello')
    expect(h.hasPreview()).toBe(false)
    // Commit lands as one isolated history entry (single undo removes it).
    h.undo()
    expect(h.text()).not.toContain('最终文本')
  })

  it('falls back to the recording-start caret (mapped through edits) or document end', () => {
    const mapped = createHeadlessComposer({ doc: 'ab' })
    mapped.setCaret(1)
    const originCaret = mapped.captureCaret(1)
    mapped.voice.updatePreview('临时', originCaret)
    mapped.voice.clearPreview()
    // Preview was cancelled (nothing live): user typed before the original capture position.
    mapped.setCaret(0)
    mapped.type('X')
    mapped.setCaret(mapped.text().length)
    // Controller still hands the original (unmapped) caret; mapped tracking must apply.
    mapped.voice.commitPreview('dictated', originCaret)
    expect(mapped.text()).toBe('Xadictatedb')

    const freshOrigin = createHeadlessComposer({ doc: 'abcdef' })
    freshOrigin.setCaret(0)
    freshOrigin.type('Z')
    freshOrigin.voice.commitPreview('-new-', freshOrigin.captureCaret(3))
    expect(freshOrigin.text()).toBe('Zab-new-cdef')

    const noCaret = createHeadlessComposer({ doc: 'end' })
    noCaret.voice.commitPreview(' tail', null)
    expect(noCaret.text()).toBe('end tail')

    const foreign = createHeadlessComposer({ doc: 'abc' })
    foreign.voice.commitPreview('!', { nodeId: 'other-node', pos: 0 })
    expect(foreign.text()).toBe('abc!')

    // Parity with old detached-DOM-range behavior: after an external draft rebuild, a stamped
    // caret captured beforehand is treated as detached and commits at document end.
    const rebuilt = createHeadlessComposer({ doc: 'before' })
    rebuilt.setCaret(2)
    const stamped = rebuilt.handle.captureCaret()!
    const rebuildTx = buildExternalDraftDispatch(
      { doc: 'before', length: 6, hasFocus: false },
      'rebuilt'
    )
    expect(rebuildTx).not.toBeNull()
    if (rebuildTx) rebuilt.rawView.dispatch(rebuildTx)
    rebuilt.voice.commitPreview('语音', stamped)
    expect(rebuilt.text()).toBe('rebuilt语音')
  })

  it('holds voice writes during IME composition (commit beats later partials) and flushes on end or blur', () => {
    const h = createHeadlessComposer({ doc: 'x' })
    const caret = h.captureCaret(1)
    h.startComposition()
    h.voice.updatePreview('临时', caret)
    h.voice.updatePreview('临时更', caret)
    h.voice.commitPreview('最终', caret)
    h.voice.updatePreview('late partial', caret)
    h.voice.updatePreview('', null)
    expect(h.hasPreview()).toBe(false)
    expect(h.text()).toBe('x')
    h.endComposition()
    expect(h.text()).toBe('x最终')
    expect(h.hasPreview()).toBe(false)

    const blurred = createHeadlessComposer({ doc: 'y' })
    const blurredCaret = blurred.captureCaret(1)
    blurred.startComposition()
    blurred.voice.commitPreview('来', blurredCaret)
    expect(blurred.text()).toBe('y')
    blurred.blur()
    expect(blurred.text()).toBe('y来')
  })

  it('dismisses a preview with Backspace only at its end (never deleting user text) and cancels cleanly', () => {
    const h = createHeadlessComposer({ doc: 'hi ' })
    const caret = h.captureCaret(3)
    h.voice.updatePreview('试听', caret)
    h.setCaret(2)
    expect(h.backspaceAtPreview()).toBe(false)
    h.setCaret(3)
    expect(h.backspaceAtPreview()).toBe(true)
    expect(h.text()).toBe('hi ')
    expect(h.hasPreview()).toBe(false)
    expect(h.onUserRemovePreview).toHaveBeenCalledOnce()
    // External draft sync keeps the doc/preview clean without emitting a false user-removal.
    const synced = createHeadlessComposer({ doc: 'a' })
    synced.voice.updatePreview('prev', synced.captureCaret(1))
    const spec = buildExternalDraftDispatch({ doc: 'a', length: 1, hasFocus: false }, 'b')
    synced.rawView.dispatch(spec!)
    expect(synced.text()).toBe('b')
    expect(synced.hasPreview()).toBe(false)
    expect(synced.onUserRemovePreview).not.toHaveBeenCalled()
  })

  it('never publishes before hydration, on external sync, or to a different chat (draft safety)', () => {
    const h = createHeadlessComposer({ doc: 'stored', hydrated: false })
    h.setCaret(6)
    h.type('!')
    expect(h.published).toEqual([])
    h.setHydrated(true)
    h.setCaret(h.text().length)
    h.type('?')
    expect(h.published.at(-1)).toBe('stored!?')
    const switchSpec = buildNodeSwitchDispatch(h.view, 'other chat', new Compartment())
    const publishedBefore = h.published.length
    h.rawView.dispatch(switchSpec)
    expect(h.text()).toBe('other chat')
    expect(h.published.length).toBe(publishedBefore)
    h.switchRenderedNode('n-next')
    h.setCaret(h.text().length)
    h.type('!')
    expect(h.published.length).toBe(publishedBefore)
    h.bindOwner('n-next')
    h.setCaret(h.text().length)
    h.type('!')
    expect(h.published.at(-1)).toBe('other chat!!')
  })

  it('inserts reference chips atomically as literal wire text with single-undo history', () => {
    const h = createHeadlessComposer({ doc: 'hi ' })
    h.setCaret(3)
    h.insertRef(NODE_REF)
    const token = h.chipToken(NODE_REF)
    expect(h.text()).toBe(`hi ${token} `)
    expect(h.wire()).toBe(h.text())
    expect(h.text()).not.toContain('﻿')
    h.undo()
    expect(h.text()).toBe('hi ')
  })
})
