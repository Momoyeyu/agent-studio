import type { ReferenceTarget } from '../../reference-tokens.ts'

/** Imperative surface of the `contentEditable` composer for toolbar buttons and prompt editing. */
export interface ComposerEditorHandle {
  getElement: () => HTMLElement | null
  focus: () => void
  moveCaretToEnd: () => void
  insertReference: (target: ReferenceTarget) => void
  insertText: (text: string, targetRange?: Range | null) => void
}

export interface HoveredChip {
  target: ReferenceTarget
  rect: DOMRect
}
