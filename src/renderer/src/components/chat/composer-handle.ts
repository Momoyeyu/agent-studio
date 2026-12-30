import type { ReferenceTarget } from '../../reference-tokens.ts'

/** Imperative surface of the `contentEditable` composer for toolbar buttons and prompt editing. */
export interface ComposerEditorHandle {
  getElement: () => HTMLElement | null
  focus: () => void
  moveCaretToEnd: () => void
  insertReference: (target: ReferenceTarget) => void
  insertText: (text: string, targetRange?: Range | null) => void
  /** Shows or replaces the provisional voice span without touching the draft or live selection. */
  setVoicePartial: (text: string, caret?: Range | null) => void
  /** Finalizes dictated text at the provisional span (or `caret`), leaving the caret after it. */
  commitVoicePartial: (text: string, caret?: Range | null, raw?: string) => void
  /** Removes any provisional voice span, leaving the rest of the draft untouched. */
  clearVoicePartial: () => void
  /** True while a provisional voice span is live in the DOM (including during `transcribing`). */
  hasVoicePartial: () => boolean
  /** Swaps the last polished dictation back to its raw transcript in place (IME-deferred). */
  revertVoicePolish: (polished: string, raw: string) => void
}

export interface HoveredChip {
  target: ReferenceTarget
  rect: DOMRect
}
