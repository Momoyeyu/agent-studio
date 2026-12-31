import { isolateHistory } from '@codemirror/commands'
import { EditorSelection } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { retainVoicePolishRevert } from '../../voice-polish-revert.ts'
import type { ComposerCaret } from './composer-handle.ts'
import type { ComposerRefRange } from './composer-markdown-ext.ts'
import { snapComposerSelection } from './composer-ref-selection.ts'
import {
  committedPolishedField,
  readCommittedPolished,
  setCommittedPolishedEffect,
  setVoicePreviewEffect,
  voicePreviewField,
} from './composer-voice-state.ts'

export type SavedCaretInsertOutcome = 'saved-caret' | 'end' | 'skipped'

export type VoiceWrite =
  | { kind: 'preview'; text: string; caret: ComposerCaret | null }
  | { kind: 'commit'; text: string; caret: ComposerCaret | null; raw?: string }
  | { kind: 'clear' }
  | { kind: 'revert'; polished: string; raw: string }

// Pure planner (headless-testable): falls back to document end (matching the previous composer).
export const planSavedCaretInsert = (
  docLength: number,
  text: string,
  caret: ComposerCaret | null | undefined,
  ownerId: string
): { pos: number; outcome: SavedCaretInsertOutcome } => {
  if (!text) return { pos: 0, outcome: 'skipped' }
  if (caret && caret.nodeId === ownerId) {
    return { pos: Math.max(0, Math.min(caret.pos, docLength)), outcome: 'saved-caret' }
  }
  return { pos: docLength, outcome: 'end' }
}

export const sliceMatchesText = (
  view: EditorView,
  from: number,
  to: number,
  expected: string
): boolean =>
  from >= 0 &&
  to >= from &&
  to <= view.state.doc.length &&
  view.state.doc.sliceString(from, to) === expected

export const snapToChipBoundary = (
  view: EditorView,
  pos: number,
  refs: readonly ComposerRefRange[]
): number => {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length))
  const snapped = snapComposerSelection(
    EditorSelection.single(clamped),
    refs,
    view.state.doc.length
  )
  return snapped?.main.head ?? clamped
}

export interface VoiceApplierContext {
  ownerId: string
  isEditable: () => boolean
  getRefs: () => readonly ComposerRefRange[]
  onClosePicker: () => void
  onVisibilityChange: (visible: boolean) => void
  onReleaseTrackedPolished: () => void
}

const insertCommittedText = (
  view: EditorView,
  pos: number,
  text: string,
  raw: string | undefined,
  ctx: VoiceApplierContext
) => {
  const end = pos + text.length
  const shouldRetain = Boolean(raw && raw !== text)
  const polishedEffect = shouldRetain
    ? setCommittedPolishedEffect.of({ from: pos, to: end, polished: text })
    : setCommittedPolishedEffect.of(null)
  view.dispatch({
    changes: { from: pos, insert: text },
    selection: { anchor: end },
    effects: [setVoicePreviewEffect.of(null), polishedEffect],
    annotations: [isolateHistory.of('full')],
    userEvent: 'input',
    scrollIntoView: true,
  })
  if (shouldRetain && raw) retainVoicePolishRevert(ctx.ownerId, raw, text)
  ctx.onClosePicker()
}

export const clearPreviewInView = (view: EditorView) =>
  view.dispatch({ effects: setVoicePreviewEffect.of(null) })

const applyPreviewWrite = (
  view: EditorView,
  write: Extract<VoiceWrite, { kind: 'preview' }>,
  ctx: VoiceApplierContext
) => {
  if (!write.text) {
    clearPreviewInView(view)
    ctx.onVisibilityChange(false)
    return
  }
  const existing = view.state.field(voicePreviewField, false)
  if (existing) {
    if (existing.text !== write.text) {
      view.dispatch({
        effects: setVoicePreviewEffect.of({ pos: existing.pos, text: write.text }),
      })
    }
    ctx.onVisibilityChange(true)
    return
  }
  const fallbackPos =
    write.caret?.nodeId === ctx.ownerId ? write.caret.pos : view.state.selection.main.head
  const anchor = snapToChipBoundary(view, fallbackPos, ctx.getRefs())
  view.dispatch({ effects: setVoicePreviewEffect.of({ pos: anchor, text: write.text }) })
  ctx.onVisibilityChange(true)
}

const applyCommitWrite = (
  view: EditorView,
  write: Extract<VoiceWrite, { kind: 'commit' }>,
  ctx: VoiceApplierContext
) => {
  ctx.onVisibilityChange(false)
  if (!write.text) {
    clearPreviewInView(view)
    return
  }
  const preview = view.state.field(voicePreviewField, false)
  view.focus()
  if (preview) {
    insertCommittedText(
      view,
      snapToChipBoundary(view, preview.pos, ctx.getRefs()),
      write.text,
      write.raw,
      ctx
    )
    return
  }
  const plan = planSavedCaretInsert(view.state.doc.length, write.text, write.caret, ctx.ownerId)
  if (plan.outcome === 'skipped') {
    clearPreviewInView(view)
    return
  }
  insertCommittedText(
    view,
    snapToChipBoundary(view, plan.pos, ctx.getRefs()),
    write.text,
    write.raw,
    ctx
  )
}

const applyRevertWrite = (
  view: EditorView,
  write: Extract<VoiceWrite, { kind: 'revert' }>,
  ctx: VoiceApplierContext
) => {
  const tracked =
    view.state.field(committedPolishedField, false) ?? readCommittedPolished(view.state)
  if (!tracked || !sliceMatchesText(view, tracked.from, tracked.to, write.polished)) {
    ctx.onReleaseTrackedPolished()
    return
  }
  view.focus()
  view.dispatch({
    changes: { from: tracked.from, to: tracked.to, insert: write.raw },
    selection: { anchor: tracked.from + write.raw.length },
    effects: setCommittedPolishedEffect.of(null),
    annotations: [isolateHistory.of('full')],
    userEvent: 'input',
    scrollIntoView: true,
  })
  ctx.onClosePicker()
}

export const applyVoiceWrite = (view: EditorView, write: VoiceWrite, ctx: VoiceApplierContext) => {
  if (write.kind === 'clear') {
    clearPreviewInView(view)
    ctx.onVisibilityChange(false)
    return
  }
  if (!ctx.isEditable()) return
  if (write.kind === 'preview') return applyPreviewWrite(view, write, ctx)
  if (write.kind === 'commit') return applyCommitWrite(view, write, ctx)
  applyRevertWrite(view, write, ctx)
}
