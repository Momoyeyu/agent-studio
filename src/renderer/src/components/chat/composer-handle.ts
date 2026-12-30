import type { ReferenceTarget } from '../../reference-tokens.ts'

export interface ComposerEditorHandle {
  getElement: () => HTMLElement | null
  focus: () => void
  moveCaretToEnd: () => void
  insertReference: (target: ReferenceTarget) => void
  insertText: (text: string, targetRange?: Range | null) => void
  setVoicePartial: (text: string, caret?: Range | null) => void
  commitVoicePartial: (text: string, caret?: Range | null, raw?: string) => void
  clearVoicePartial: () => void
  hasVoicePartial: () => boolean
  revertVoicePolish: (polished: string, raw: string) => void
}

export interface HoveredChip {
  target: ReferenceTarget
  rect: DOMRect
}
