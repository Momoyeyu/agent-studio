import type { Transaction } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { clearVoicePolishRevert, getVoicePolishRevert } from '../../voice-polish-revert.ts'
import type { ComposerCaret } from './composer-handle.ts'
import type { ComposerRefRange } from './composer-markdown-ext.ts'
import {
  applyVoiceWrite,
  clearPreviewInView,
  sliceMatchesText,
  type VoiceWrite,
} from './composer-voice-applier.ts'
import {
  committedPolishedField,
  externalComposerSync,
  isCaretAtVoicePreviewEnd,
  setCommittedPolishedEffect,
  voicePreviewField,
} from './composer-voice-state.ts'

export interface VoiceSessionDeps {
  getView: () => EditorView | null
  getOwnerId: () => string
  isEditable: () => boolean
  isComposing: () => boolean
  getRefs: () => readonly ComposerRefRange[]
  onUserRemovePreview: () => void
  onClosePicker: () => void
  onVisibilityChange: (visible: boolean) => void
}

// Tracks the recording-start caret through document edits; external sync invalidates it.
// Callers (voice-input-controller) pass the original unmapped caret repeatedly, so for the same
// origin we resolve to the mapped position; a new explicit origin replaces the tracked capture.
// Carets stamped with an older sync generation (captured before an external draft rebuild) are
// treated as detached and return null so commits fall back to document end.
const createCapturedCaretTracker = (ownerId: string) => {
  let captured: { originPos: number; pos: number; valid: boolean } | null = null
  let syncGeneration = 0
  const adopt = (pos: number) => {
    captured = { originPos: pos, pos, valid: true }
    return { nodeId: ownerId, pos, generation: syncGeneration }
  }
  const isStale = (caret: ComposerCaret) =>
    caret.generation !== undefined && caret.generation !== syncGeneration
  return {
    syncGeneration: () => syncGeneration,
    record: (caret: ComposerCaret | null) => {
      if (caret?.nodeId !== ownerId || isStale(caret)) return
      if (captured?.valid && captured.originPos === caret.pos) return
      adopt(caret.pos)
    },
    resolve: (explicit: ComposerCaret | null | undefined): ComposerCaret | null => {
      if (explicit?.nodeId === ownerId) {
        if (isStale(explicit)) return null
        if (captured?.valid && captured.originPos === explicit.pos) {
          return { nodeId: ownerId, pos: captured.pos, generation: syncGeneration }
        }
        return adopt(explicit.pos)
      }
      if (captured?.valid) {
        return { nodeId: ownerId, pos: captured.pos, generation: syncGeneration }
      }
      return null
    },
    map: (tr: Transaction) => {
      if (!tr.docChanged) return
      if (tr.annotation(externalComposerSync)) {
        syncGeneration += 1
        if (captured) captured = { ...captured, valid: false }
        return
      }
      if (!captured) return
      captured = { ...captured, pos: tr.changes.mapPos(captured.pos, 1) }
    },
  }
}

// Owns deferred voice writes (held during IME composition; commit supersedes later partials).
export const createComposerVoiceSession = (deps: VoiceSessionDeps) => {
  const ownerId = deps.getOwnerId()
  const capture = createCapturedCaretTracker(ownerId)
  let pending: VoiceWrite | null = null
  let visible = false

  const isCurrentOwner = () => deps.getOwnerId() === ownerId
  const setVisible = (next: boolean) => {
    if (visible === next) return
    visible = next
    deps.onVisibilityChange(next)
  }

  const releaseTrackedPolished = () => {
    clearVoicePolishRevert(ownerId)
    const view = deps.getView()
    if (view?.state.field(committedPolishedField, false)) {
      view.dispatch({ effects: setCommittedPolishedEffect.of(null) })
    }
  }

  const flush = () => {
    if (!pending || deps.isComposing() || !isCurrentOwner()) return
    const view = deps.getView()
    const write = pending
    pending = null
    if (!view) return
    applyVoiceWrite(view, write, {
      ownerId,
      isEditable: deps.isEditable,
      getRefs: deps.getRefs,
      onClosePicker: deps.onClosePicker,
      onVisibilityChange: setVisible,
      onReleaseTrackedPolished: releaseTrackedPolished,
    })
  }

  const enqueue = (write: VoiceWrite) => {
    if (!isCurrentOwner()) return
    flush()
    if (pending?.kind === 'commit' && write.kind !== 'commit') return
    pending = write
    flush()
  }

  return {
    ownerId,
    syncGeneration: capture.syncGeneration,
    flush,
    dropPending: () => {
      pending = null
    },
    mapCapturedCaret: capture.map,
    updatePreview: (text: string, caret: ComposerCaret | null = null) => {
      capture.record(caret)
      if (!text) {
        enqueue({ kind: 'clear' })
        return
      }
      enqueue({ kind: 'preview', text, caret: capture.resolve(caret) })
    },
    commitPreview: (text: string, caret: ComposerCaret | null = null, raw?: string) => {
      enqueue({
        kind: 'commit',
        text,
        caret: capture.resolve(caret),
        ...(raw !== undefined ? { raw } : {}),
      })
    },
    clearPreview: () => enqueue({ kind: 'clear' }),
    detachPreviewSilently: () => {
      pending = null
      const view = deps.getView()
      if (view) clearPreviewInView(view)
      setVisible(false)
    },
    dismissPreviewAtCaret: () => {
      const view = deps.getView()
      if (!view || !isCaretAtVoicePreviewEnd(view.state)) return false
      pending = null
      clearPreviewInView(view)
      setVisible(false)
      deps.onUserRemovePreview()
      return true
    },
    hasVisiblePreview: () => {
      const view = deps.getView()
      return Boolean(view?.state.field(voicePreviewField, false)?.text)
    },
    revertPolished: (polished: string, raw: string) => enqueue({ kind: 'revert', polished, raw }),
    syncPolishedRetention: () => {
      const view = deps.getView()
      const retained = getVoicePolishRevert(ownerId)
      if (!view || !retained) return
      const tracked = view.state.field(committedPolishedField, false)
      if (tracked && sliceMatchesText(view, tracked.from, tracked.to, retained.polished)) return
      releaseTrackedPolished()
    },
  }
}

export type ComposerVoiceSession = ReturnType<typeof createComposerVoiceSession>
