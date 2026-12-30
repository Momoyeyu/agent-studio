import { CUSHION } from './composer-chip-guard.ts'
import type { ComposerSegment } from './composer-doc.ts'

export const VOICE_PARTIAL_ATTR = 'data-as-voice-partial'

// Secondary label token (`--as-label-secondary`, themed for light + dark) marks uncommitted speech;
// finalize swaps the span for plain text in the composer's normal `text-ink` color.
const VOICE_PARTIAL_CLASS = 'text-muted'

export const isVoicePartialElement = (node: Node): boolean =>
  node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(VOICE_PARTIAL_ATTR)

export interface VoicePartialDomDeps {
  insertSegments: (host: HTMLElement, segments: ComposerSegment[]) => void
  isLiveCaret: (host: HTMLElement, range: Range) => boolean
  syncHeight: () => void
  onVisibilityChange: (visible: boolean) => void
  /** Fired when an attached span was removed from its host outside `clear`/`commit` (a user edit). */
  onUserRemove?: () => void
}

export interface VoicePartialController {
  /** Shows or replaces the provisional text in place, anchoring at `caret` on first non-empty text. */
  update: (host: HTMLElement, text: string, caret: Range | null) => void
  /** Replaces a live provisional span with final draft text and leaves the caret right after it. */
  commit: (host: HTMLElement, text: string) => boolean
  /** Removes the provisional span, leaving the rest of the draft untouched. */
  clear: () => void
  /**
   * Reconciles the tracked span after a host edit: returns true (and fires `onUserRemove` once)
   * when a span this controller attached is no longer inside `host`.
   */
  syncExternalRemoval: (host: HTMLElement) => boolean
  hasVisiblePartial: (host: HTMLElement) => boolean
}

const isNonEmptyText = (node: Node | null): node is Text =>
  Boolean(node && node.nodeType === Node.TEXT_NODE && (node as Text).data.length > 0)

const livePartialSpan = (
  host: HTMLElement,
  span: HTMLSpanElement | null
): HTMLSpanElement | null => (span?.isConnected && host.contains(span) ? span : null)

const createPartialSpan = (host: HTMLElement): HTMLSpanElement => {
  const span = host.ownerDocument.createElement('span')
  span.setAttribute(VOICE_PARTIAL_ATTR, '')
  span.setAttribute('data-testid', 'composer-voice-partial')
  span.contentEditable = 'false'
  span.className = VOICE_PARTIAL_CLASS
  return span
}

/**
 * Anchors `span` at the caret captured when recording started (or end-of-host) through a cloned
 * range, so an actively typing or IME-composing user never loses their live selection. Caret
 * cushions mirror `@` chips so WKWebView cannot canonicalize a boundary caret into this island.
 */
const insertPartialSpan = (
  host: HTMLElement,
  span: HTMLSpanElement,
  caret: Range | null,
  isLiveCaret: VoicePartialDomDeps['isLiveCaret']
): void => {
  const doc = host.ownerDocument
  if (caret && isLiveCaret(host, caret)) {
    const anchor = caret.cloneRange()
    anchor.collapse(false)
    anchor.insertNode(span)
  } else {
    host.appendChild(span)
  }
  const parent = span.parentNode
  if (!parent) return
  if (!isNonEmptyText(span.previousSibling)) parent.insertBefore(doc.createTextNode(CUSHION), span)
  if (!isNonEmptyText(span.nextSibling)) {
    parent.insertBefore(doc.createTextNode(CUSHION), span.nextSibling)
  }
}

/**
 * Collapses the selection onto `span`'s position and removes it so the caller's `insertSegments`
 * (`execCommand('insertText')` when available) drops the final transcript there with the caret
 * right after it. Anchoring inside the preceding text node avoids a host child-index boundary.
 */
const collapseSelectionOntoSpan = (host: HTMLElement, span: HTMLSpanElement): boolean => {
  const selection = host.ownerDocument.getSelection()
  const parent = span.parentNode
  if (!selection || !parent) return false
  const previous = span.previousSibling
  const index = Array.from(parent.childNodes).indexOf(span)
  span.remove()
  const range = host.ownerDocument.createRange()
  if (isNonEmptyText(previous) && previous.isConnected) {
    range.setStart(previous, previous.data.length)
  } else {
    range.setStart(parent, Math.max(0, Math.min(index, parent.childNodes.length)))
  }
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
  return true
}

/**
 * Owns the single live provisional voice `<span>` inside a composer host. The span is a
 * `contenteditable="false"` DOM marker rather than a character offset, so typing elsewhere cannot
 * shift or corrupt it, and `readHostSegments` skips it so partial text never enters the draft.
 *
 * Detach reason: `span` is non-null only between this controller attaching it and `clear`/`commit`
 * releasing it (both null the reference before removing the node). Callers that rebuild the host
 * (`renderSegmentsToHost`) call `clear()` first, so a still-tracked span missing from `host` in
 * `syncExternalRemoval` can only be a user edit (Backspace/Delete/cut/selection replace).
 */
export const createVoicePartialController = (deps: VoicePartialDomDeps): VoicePartialController => {
  let span: HTMLSpanElement | null = null
  let visible = false

  const setVisible = (next: boolean) => {
    if (visible === next) return
    visible = next
    deps.onVisibilityChange(next)
  }

  const detach = () => {
    const current = span
    span = null
    setVisible(false)
    if (!current) return
    current.remove()
    deps.syncHeight()
  }

  return {
    update: (host, text, caret) => {
      if (!text) {
        detach()
        return
      }
      const current = livePartialSpan(host, span)
      if (current) {
        setVisible(true)
        if (current.textContent === text) return
        current.textContent = text
        deps.syncHeight()
        return
      }
      const next = createPartialSpan(host)
      next.textContent = text
      insertPartialSpan(host, next, caret, deps.isLiveCaret)
      span = next
      setVisible(true)
      deps.syncHeight()
    },
    commit: (host, text) => {
      const current = livePartialSpan(host, span)
      span = null
      setVisible(false)
      if (!current || !text) {
        current?.remove()
        return false
      }
      host.focus({ preventScroll: true })
      if (!collapseSelectionOntoSpan(host, current)) return false
      deps.insertSegments(host, [{ type: 'text', text }])
      return true
    },
    clear: detach,
    syncExternalRemoval: (host) => {
      const current = span
      // `host.contains` (not `isConnected`) so detaching the whole host on unmount is never
      // mistaken for the user deleting the span out of a still-mounted composer.
      if (!current || host.contains(current)) return false
      span = null
      setVisible(false)
      deps.onUserRemove?.()
      return true
    },
    hasVisiblePartial: (host) => Boolean(livePartialSpan(host, span)),
  }
}
