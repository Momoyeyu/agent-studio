import type { ComposerSegment } from './composer-doc.ts'
import { getHostSelectionRange, placeCaretAtEnd } from './composer-dom.ts'
import { ensureSelectionInHost } from './rich-composer-handlers.ts'

export type SavedCaretOutcome = 'saved-caret' | 'end' | 'skipped'

type InsertSegments = (host: HTMLElement, segments: ComposerSegment[]) => void

export const captureComposerCaret = (host: HTMLElement | null): Range | null =>
  host ? (getHostSelectionRange(host)?.cloneRange() ?? null) : null

export const isLiveHostRange = (host: HTMLElement, range: Range): boolean =>
  range.startContainer !== host &&
  range.endContainer !== host &&
  host.contains(range.startContainer) &&
  host.contains(range.endContainer)

export const insertTextAtSavedCaret = (
  host: HTMLElement,
  text: string,
  targetRange: Range | null | undefined,
  insertSegments: InsertSegments
): SavedCaretOutcome => {
  if (!text) return 'skipped'
  host.focus({ preventScroll: true })
  const selection = host.ownerDocument.getSelection()
  const restored = Boolean(targetRange && selection && isLiveHostRange(host, targetRange))
  if (restored && targetRange && selection) {
    selection.removeAllRanges()
    selection.addRange(targetRange)
    ensureSelectionInHost(host)
  } else {
    placeCaretAtEnd(host)
  }
  insertSegments(host, [{ type: 'text', text }])
  return restored ? 'saved-caret' : 'end'
}
