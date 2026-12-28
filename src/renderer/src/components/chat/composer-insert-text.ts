import type { ComposerSegment } from './composer-doc.ts'
import { getHostSelectionRange, placeCaretAtEnd } from './composer-dom.ts'
import { ensureSelectionInHost } from './rich-composer-handlers.ts'

export type SavedCaretOutcome = 'saved-caret' | 'end' | 'skipped'

type InsertSegments = (host: HTMLElement, segments: ComposerSegment[]) => void

/** Snapshot of the live caret inside `host`, cloned so later selection changes cannot mutate it. */
export const captureComposerCaret = (host: HTMLElement | null): Range | null =>
  host ? (getHostSelectionRange(host)?.cloneRange() ?? null) : null

// Rejects ranges detached by a DOM rebuild (node switch / draft restore) and host-level boundaries
// whose offsets may no longer be valid, so voice transcripts fall back to end-of-draft instead.
export const isLiveHostRange = (host: HTMLElement, range: Range): boolean =>
  range.startContainer !== host &&
  range.endContainer !== host &&
  host.contains(range.startContainer) &&
  host.contains(range.endContainer)

/**
 * Inserts dictated text at the caret saved when recording started, falling back to end-of-draft
 * when that range no longer belongs to `host`. Existing text nodes and `@` chips are preserved.
 */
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
