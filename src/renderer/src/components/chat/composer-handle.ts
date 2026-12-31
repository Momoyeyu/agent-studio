import type { ReferenceTarget } from '../../reference-tokens.ts'

// Editor-agnostic caret capture (CodeMirror doc position bound to its owning chat node, stamped
// with the editor's external-sync generation when available).
export interface ComposerCaret {
  nodeId: string
  pos: number
  generation?: number
}

export interface ComposerEditorHandle {
  getElement: () => HTMLElement | null
  focus: () => void
  moveCaretToEnd: () => void
  captureCaret: () => ComposerCaret | null
  insertReference: (target: ReferenceTarget) => void
  insertText: (text: string, caret?: ComposerCaret | null) => void
  setVoicePartial: (text: string, caret?: ComposerCaret | null) => void
  commitVoicePartial: (text: string, caret?: ComposerCaret | null, raw?: string) => void
  clearVoicePartial: () => void
  hasVoicePartial: () => boolean
  revertVoicePolish: (polished: string, raw: string) => void
}

export interface HoveredChip {
  target: ReferenceTarget
  rect: DOMRect
}
