import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import {
  parseComposerWire,
  serializeComposerSegments,
} from '../../src/renderer/src/components/chat/composer-doc.ts'
import {
  composerPlaceholderText,
  createComposerEditorHandle,
} from '../../src/renderer/src/components/chat/composer-editor-bindings.ts'
import { buildComposerDecorations } from '../../src/renderer/src/components/chat/composer-md-decorations.ts'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'

// Issue #14: the empty composer must serialize empty (no phantom lines/markers), show its
// placeholder (except while a provisional voice preview is visible), and keep a native line box
// (visual caret paint itself is covered in the Playwright WebKit/Chromium suite).
describe('empty composer invariants (#14, CM6 editor)', () => {
  it('keeps an empty draft free of decorations/markers and serializes to empty', () => {
    const state = EditorState.create({ doc: '', selection: EditorSelection.single(0) })
    const built = buildComposerDecorations({
      state,
      viewMode: 'rendered',
      chipDecorations: () => [],
    })
    expect(built.decorationSet.size).toBe(0)
    expect(built.refs).toEqual([])
    expect(parseComposerWire(state.doc.toString())).toEqual([])
    expect(serializeComposerSegments(parseComposerWire(state.doc.toString()))).toBe('')
    expect(composerPlaceholderText('给 Worker 发送消息…', false)).toBe('给 Worker 发送消息…')
  })

  it('wipes via editing back to an empty doc without leaving phantom newlines', () => {
    const h = createHeadlessComposer({ doc: 'hello' })
    h.setCaret(0)
    const editor = createComposerEditorHandle({
      getView: () => h.view,
      getOwnerId: () => 'n-headless',
      getVoiceSession: () => h.voice,
      getMention: () => null,
      isEditable: () => true,
    })
    editor.focus()
    h.rawView.dispatch({ changes: { from: 0, to: 5 } })
    expect(h.text()).toBe('')
    expect(h.wire()).toBe('')
    expect(h.hasPreview()).toBe(false)
    expect(h.placeholderText('placeholder')).toBe('placeholder')
    // One Shift+Enter on an empty doc produces exactly one newline (not two).
    h.shiftEnter()
    expect(h.text()).toBe('\n')
  })

  it('restores placeholder eligibility and keeps no residue when dictation is cancelled or empty-committed', () => {
    for (const mode of ['clear', 'empty-commit', 'dismiss'] as const) {
      const h = createHeadlessComposer({ doc: '' })
      h.voice.updatePreview('临时', h.captureCaret(0))
      expect(h.hasPreview()).toBe(true)
      expect(h.placeholderText('给 Worker 发送消息…')).toBe('')
      expect(h.text()).toBe('')
      if (mode === 'clear') h.voice.clearPreview()
      else if (mode === 'empty-commit') h.voice.commitPreview('', h.captureCaret(0))
      else {
        h.setCaret(0)
        expect(h.backspaceAtPreview()).toBe(true)
        expect(h.onUserRemovePreview).toHaveBeenCalled()
      }
      expect(h.hasPreview()).toBe(false)
      expect(h.text()).toBe('')
      expect(h.wire()).toBe('')
      expect(h.placeholderText('给 Worker 发送消息…')).toBe('给 Worker 发送消息…')
    }
  })

  it('commits into an empty draft and clears the preview after user text exists (no filler hacks)', () => {
    const h = createHeadlessComposer({ doc: '' })
    h.voice.updatePreview('你好', h.captureCaret(0))
    h.voice.commitPreview('你好，世界', h.captureCaret(0))
    expect(h.text()).toBe('你好，世界')
    expect(h.hasPreview()).toBe(false)
    expect(h.placeholderText('placeholder')).toBe('placeholder')
  })
})
