import { Annotation, type EditorState, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'

export const VOICE_PREVIEW_ATTR = 'data-as-voice-partial'

export interface ProvisionalVoicePreview {
  pos: number
  text: string
}

export interface CommittedPolishedRange {
  from: number
  to: number
  polished: string
}

// Marks transactions that come from external draft sync (store switch/restore/send-clear).
export const externalComposerSync = Annotation.define<boolean>()
export const setVoicePreviewEffect = StateEffect.define<ProvisionalVoicePreview | null>()
export const setCommittedPolishedEffect = StateEffect.define<CommittedPolishedRange | null>()

class VoicePreviewWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }
  override eq(other: VoicePreviewWidget): boolean {
    return other.text === this.text
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'as-voice-preview'
    el.setAttribute(VOICE_PREVIEW_ATTR, '')
    el.setAttribute('data-testid', 'composer-voice-partial')
    el.contentEditable = 'false'
    el.textContent = this.text
    return el
  }
  override ignoreEvent(): boolean {
    return true
  }
}

// Provisional dictation stays view-only (never in doc/history/wire). Anchoring with assoc -1 keeps
// it before characters the user types at the same position, so commit lands before their typing.
export const voicePreviewField = StateField.define<ProvisionalVoicePreview | null>({
  create: () => null,
  update(value, tr) {
    let next = value
    if (next && tr.docChanged) {
      next = { ...next, pos: Math.min(tr.changes.mapPos(next.pos, -1), tr.state.doc.length) }
    }
    if (tr.annotation(externalComposerSync)) next = null
    for (const effect of tr.effects) {
      if (effect.is(setVoicePreviewEffect)) next = effect.value
    }
    return next
  },
})

// Tracks the committed polished insertion so "restore raw" targets that exact span (never a
// duplicate elsewhere); cleared when external sync replaces the draft or explicitly released.
export const committedPolishedField = StateField.define<CommittedPolishedRange | null>({
  create: () => null,
  update(value, tr) {
    let next = value
    if (next && tr.docChanged) {
      const from = tr.changes.mapPos(next.from, 1)
      const to = tr.changes.mapPos(next.to, -1)
      next = from <= to ? { ...next, from, to } : null
    }
    if (tr.annotation(externalComposerSync)) next = null
    for (const effect of tr.effects) {
      if (effect.is(setCommittedPolishedEffect)) next = effect.value
    }
    return next
  },
})

export const readCommittedPolished = (state: EditorState): CommittedPolishedRange | null => {
  const tracked = state.field(committedPolishedField, false)
  if (!tracked || tracked.to < tracked.from || tracked.to > state.doc.length) return null
  if (state.doc.sliceString(tracked.from, tracked.to) !== tracked.polished) return null
  return tracked
}

export const hasVisibleVoicePreview = (state: EditorState): boolean => {
  const preview = state.field(voicePreviewField, false)
  return Boolean(preview?.text)
}

export const isCaretAtVoicePreviewEnd = (state: EditorState): boolean => {
  const preview = state.field(voicePreviewField, false)
  if (!preview?.text) return false
  const main = state.selection.main
  return main.empty && main.head === preview.pos
}

export const voicePreviewDecorations = EditorView.decorations.compute(
  [voicePreviewField],
  (state): DecorationSet => {
    const preview = state.field(voicePreviewField)
    if (!preview?.text) return Decoration.none
    const pos = Math.max(0, Math.min(preview.pos, state.doc.length))
    return Decoration.set([
      Decoration.widget({ widget: new VoicePreviewWidget(preview.text), side: -1 }).range(pos),
    ])
  }
)
