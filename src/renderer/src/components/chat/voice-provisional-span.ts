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
interface Preview {
  span: HTMLSpanElement
  split?: { left: Text; right: Text }
}

const removePreview = ({ span, split }: Preview) => {
  const adjacent = split && span.previousSibling === split.left && span.nextSibling === split.right
  span.remove()
  if (!split || !adjacent) return
  const { left, right } = split
  const selection = left.ownerDocument.getSelection()
  const offset = left.data.length
  const anchor = selection?.anchorNode
  const focus = selection?.focusNode
  const start = selection?.anchorOffset ?? 0
  const end = selection?.focusOffset ?? 0
  left.appendData(right.data)
  right.remove()
  if (anchor && focus && (anchor === right || focus === right)) {
    selection?.setBaseAndExtent(
      anchor === right ? left : anchor,
      anchor === right ? start + offset : start,
      focus === right ? left : focus,
      focus === right ? end + offset : end
    )
  }
}

const insertPartialSpan = (
  host: HTMLElement,
  span: HTMLSpanElement,
  caret: Range | null,
  isLiveCaret: VoicePartialDomDeps['isLiveCaret']
): Preview => {
  const preview: Preview = { span }
  const doc = host.ownerDocument
  if (caret && isLiveCaret(host, caret)) {
    const anchor = caret.cloneRange()
    anchor.collapse(false)
    const left = anchor.startContainer
    anchor.insertNode(span)
    const right = span.nextSibling
    if (isNonEmptyText(left) && isNonEmptyText(right)) preview.split = { left, right }
  } else {
    host.appendChild(span)
  }
  const parent = span.parentNode
  if (!parent) return preview
  if (!isNonEmptyText(span.previousSibling)) parent.insertBefore(doc.createTextNode(CUSHION), span)
  if (!isNonEmptyText(span.nextSibling)) {
    parent.insertBefore(doc.createTextNode(CUSHION), span.nextSibling)
  }
  return preview
}

/**
 * Collapses the selection onto `span`'s position and removes it so the caller's `insertSegments`
 * (`execCommand('insertText')` when available) drops the final transcript there with the caret
 * right after it. Anchoring inside the preceding text node avoids a host child-index boundary.
 */
const collapseSelectionOntoSpan = (host: HTMLElement, preview: Preview): boolean => {
  const { span } = preview
  const selection = host.ownerDocument.getSelection()
  const parent = span.parentNode
  if (!selection || !parent) return false
  const previous = span.previousSibling
  const index = Array.from(parent.childNodes).indexOf(span)
  const offset = isNonEmptyText(previous) ? previous.data.length : 0
  removePreview(preview)
  const range = host.ownerDocument.createRange()
  if (isNonEmptyText(previous) && previous.isConnected) {
    range.setStart(previous, offset)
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
  let preview: Preview | null = null
  let visible = false

  const setVisible = (next: boolean) => {
    if (visible === next) return
    visible = next
    deps.onVisibilityChange(next)
  }

  const detach = () => {
    const current = preview
    preview = null
    setVisible(false)
    if (!current) return
    removePreview(current)
    deps.syncHeight()
  }

  return {
    update: (host, text, caret) => {
      if (!text) {
        detach()
        return
      }
      const current = livePartialSpan(host, preview?.span ?? null)
      if (current) {
        setVisible(true)
        if (current.textContent === text) return
        current.textContent = text
        deps.syncHeight()
        return
      }
      const next = createPartialSpan(host)
      next.textContent = text
      preview = insertPartialSpan(host, next, caret, deps.isLiveCaret)
      setVisible(true)
      deps.syncHeight()
    },
    commit: (host, text) => {
      const current = preview
      preview = null
      setVisible(false)
      if (!current || !text || !livePartialSpan(host, current.span)) {
        if (current) removePreview(current)
        return false
      }
      host.focus({ preventScroll: true })
      if (!collapseSelectionOntoSpan(host, current)) return false
      deps.insertSegments(host, [{ type: 'text', text }])
      return true
    },
    clear: detach,
    syncExternalRemoval: (host) => {
      if (!preview || host.contains(preview.span)) return false
      preview = null
      setVisible(false)
      deps.onUserRemove?.()
      return true
    },
    hasVisiblePartial: (host) => Boolean(livePartialSpan(host, preview?.span ?? null)),
  }
}
