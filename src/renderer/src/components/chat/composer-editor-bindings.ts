import { history, isolateHistory } from '@codemirror/commands'
import { type Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, type ViewUpdate } from '@codemirror/view'
import { composerRefreshEffects } from './composer-editor-state.ts'
import type { ComposerCaret, ComposerEditorHandle } from './composer-handle.ts'
import type { ComposerMentionController } from './composer-mention.ts'
import { insertReferenceToken } from './composer-ref-chips.ts'
import type { ComposerVoiceSession } from './composer-voice-session.ts'
import { externalComposerSync, hasVisibleVoicePreview } from './composer-voice-state.ts'

export const composerEditableExtension = (
  enabled: boolean,
  disabled: boolean,
  readOnly: boolean
): Extension => [
  EditorView.editable.of(enabled),
  EditorState.readOnly.of(!enabled),
  EditorView.contentAttributes.of({
    ...(disabled ? { 'aria-disabled': 'true' } : {}),
    ...(readOnly ? { 'aria-readonly': 'true' } : {}),
  }),
]

export const composerAriaExtension = (
  label: string,
  controls: string,
  activeId: string
): Extension =>
  EditorView.contentAttributes.of({
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': label,
    ...(controls ? { 'aria-controls': controls } : {}),
    ...(activeId ? { 'aria-activedescendant': activeId } : {}),
  })

export const composerStaticAttributes = EditorView.contentAttributes.of({
  spellcheck: 'false',
  tabindex: '0',
  'data-composer-host': '',
  'data-testid': 'chat-composer-input',
})

// Hide the empty-draft placeholder while a view-only provisional preview is visible at pos 0.
export const composerPlaceholderText = (text: string, hasVisiblePreview: boolean): string =>
  hasVisiblePreview ? '' : text

export interface UpdateListenerDeps {
  getVoiceSession: () => ComposerVoiceSession | null
  getMention: () => Pick<ComposerMentionController, 'updateTrigger' | 'resetDismissed'> | null
  getOwnerId: () => string
  getCurrentNodeId: () => string
  isHydrated: () => boolean
  onPublished: (text: string) => void
  onClearHover: () => void
  onPreviewVisibilityChange: (visible: boolean) => void
}

// Draft-safety invariant: publishes only non-external transactions after hydration, and only when
// the editor's bound owner matches the chat currently rendered.
export const buildNodeSwitchDispatch = (
  view: Pick<EditorView, 'state'>,
  draft: string,
  historyCompartment: Compartment
) => ({
  changes: { from: 0, to: view.state.doc.length, insert: draft },
  selection: { anchor: 0 },
  annotations: [externalComposerSync.of(true), isolateHistory.of('full')],
  effects: [
    composerRefreshEffects.composing(false),
    composerRefreshEffects.refresh(),
    historyCompartment.reconfigure(history()),
  ],
})

// Returns null when the draft already matches the editor document (e.g. store echoes of our edit).
export const buildExternalDraftDispatch = (
  view: { doc: string; length: number; hasFocus: boolean },
  draft: string
) => {
  if (draft === view.doc) return null
  const nextCaret = draft.length === 0 || !view.hasFocus ? 0 : draft.length
  return {
    changes: { from: 0, to: view.length, insert: draft },
    selection: { anchor: Math.min(nextCaret, draft.length) },
    annotations: [externalComposerSync.of(true), isolateHistory.of('full')],
  }
}

export type ComposerUpdateSnapshot = Pick<
  ViewUpdate,
  'state' | 'startState' | 'docChanged' | 'selectionSet' | 'focusChanged' | 'transactions'
>

export const runComposerUpdateEffects = (
  update: ComposerUpdateSnapshot,
  deps: UpdateListenerDeps
): void => {
  for (const tr of update.transactions) deps.getVoiceSession()?.mapCapturedCaret(tr)
  const isExternal = update.transactions.some((tr) => tr.annotation(externalComposerSync))
  if (update.docChanged) {
    deps.onClearHover()
    deps.getMention()?.resetDismissed()
    const canPublish =
      !isExternal && deps.isHydrated() && deps.getOwnerId() === deps.getCurrentNodeId()
    if (canPublish) deps.onPublished(update.state.doc.toString())
  }
  if (update.docChanged || update.selectionSet || update.focusChanged) {
    deps.getMention()?.updateTrigger()
  }
  if (update.docChanged) deps.getVoiceSession()?.syncPolishedRetention()
  const previewVisible = hasVisibleVoicePreview(update.state)
  if (previewVisible !== hasVisibleVoicePreview(update.startState)) {
    deps.onPreviewVisibilityChange(previewVisible)
  }
}

export const createComposerUpdateListener = (deps: UpdateListenerDeps) =>
  EditorView.updateListener.of((update) => runComposerUpdateEffects(update, deps))

const buildInsertTransaction = (from: number, to: number, text: string) => ({
  changes: { from, to, insert: text },
  selection: { anchor: from + text.length },
  annotations: isolateHistory.of('full'),
  userEvent: 'input' as const,
  scrollIntoView: true,
})

export interface EditorHandleDeps {
  getView: () => EditorView | null
  getOwnerId: () => string
  getVoiceSession: () => ComposerVoiceSession | null
  getMention: () => Pick<ComposerMentionController, 'closePicker'> | null
  isEditable: () => boolean
}

export const createComposerEditorHandle = (deps: EditorHandleDeps): ComposerEditorHandle => {
  const insertAtCaret = (text: string, caret?: ComposerCaret | null) => {
    const view = deps.getView()
    if (!view || !deps.isEditable() || !text) return
    const owned = caret?.nodeId === deps.getOwnerId() ? caret : null
    if (owned) {
      const pos = Math.max(0, Math.min(owned.pos, view.state.doc.length))
      view.dispatch(buildInsertTransaction(pos, pos, text))
    } else if (view.hasFocus) {
      const main = view.state.selection.main
      view.dispatch(buildInsertTransaction(main.from, main.to, text))
    } else {
      const end = view.state.doc.length
      view.dispatch(buildInsertTransaction(end, end, text))
    }
    view.contentDOM.focus({ preventScroll: true })
    deps.getMention()?.closePicker()
  }
  return {
    getElement: () => deps.getView()?.contentDOM ?? null,
    focus: () => deps.getView()?.contentDOM.focus({ preventScroll: true }),
    moveCaretToEnd: () => {
      const view = deps.getView()
      if (!view) return
      view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true })
    },
    captureCaret: () => {
      const view = deps.getView()
      if (!view) return null
      const main = view.state.selection.main
      const generation = deps.getVoiceSession()?.syncGeneration()
      return {
        nodeId: deps.getOwnerId(),
        pos: main.empty ? main.head : main.to,
        ...(generation !== undefined ? { generation } : {}),
      }
    },
    insertReference: (target) => {
      const view = deps.getView()
      if (!view || !deps.isEditable()) return
      insertReferenceToken(view, target)
      deps.getMention()?.closePicker()
    },
    insertText: insertAtCaret,
    setVoicePartial: (text, caret) => deps.getVoiceSession()?.updatePreview(text, caret ?? null),
    commitVoicePartial: (text, caret, raw) =>
      deps.getVoiceSession()?.commitPreview(text, caret ?? null, raw),
    clearVoicePartial: () => deps.getVoiceSession()?.clearPreview(),
    hasVoicePartial: () => {
      if (deps.getVoiceSession()?.hasVisiblePreview()) return true
      const view = deps.getView()
      return view ? hasVisibleVoicePreview(view.state) : false
    },
    revertVoicePolish: (polished, raw) => deps.getVoiceSession()?.revertPolished(polished, raw),
  }
}
