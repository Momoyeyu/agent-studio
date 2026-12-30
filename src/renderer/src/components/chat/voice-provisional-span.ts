import { CUSHION, isCushionText } from './composer-chip-guard.ts'
import type { ComposerSegment } from './composer-doc.ts'

export const VOICE_PARTIAL_ATTR = 'data-as-voice-partial'

const VOICE_PARTIAL_CLASS = 'text-muted'

export const isVoicePartialElement = (node: Node): boolean =>
  node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(VOICE_PARTIAL_ATTR)

export interface VoicePartialDomDeps {
  insertSegments: (host: HTMLElement, segments: ComposerSegment[]) => void
  isLiveCaret: (host: HTMLElement, range: Range) => boolean
  syncHeight: () => void
  onVisibilityChange: (visible: boolean) => void
  onUserRemove?: () => void
}

export interface VoicePartialController {
  update: (host: HTMLElement, text: string, caret: Range | null) => void
  commit: (host: HTMLElement, text: string) => boolean
  clear: () => void
  syncExternalRemoval: (host: HTMLElement) => boolean
  hasVisiblePartial: (host: HTMLElement) => boolean
}

const isNonEmptyText = (node: Node | null): node is Text =>
  Boolean(node && node.nodeType === Node.TEXT_NODE && (node as Text).data.length > 0)

const isBlankLineBreak = (node: Node | null): boolean =>
  Boolean(node && node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName === 'BR')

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
  cushions?: Text[]
}

const removePreview = ({ span, split, cushions }: Preview, pruneCushions = false) => {
  const adjacent = split && span.previousSibling === split.left && span.nextSibling === split.right
  span.remove()
  if (pruneCushions) {
    for (const cushion of cushions ?? []) {
      if (isCushionText(cushion.data)) cushion.remove()
    }
  }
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
    if (host.childNodes.length === 1 && isBlankLineBreak(host.firstChild)) host.replaceChildren()
    host.appendChild(span)
  }
  const parent = span.parentNode
  if (!parent) return preview
  const cushions: Text[] = []
  if (!isNonEmptyText(span.previousSibling)) {
    const before = doc.createTextNode(CUSHION)
    parent.insertBefore(before, span)
    cushions.push(before)
  }
  if (!isNonEmptyText(span.nextSibling)) {
    const after = doc.createTextNode(CUSHION)
    parent.insertBefore(after, span.nextSibling)
    cushions.push(after)
  }
  if (cushions.length > 0) preview.cushions = cushions
  return preview
}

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
    removePreview(current, true)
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
        if (current) removePreview(current, true)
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
