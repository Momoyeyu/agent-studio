import {
  REFERENCE_CHIP_CLASS,
  REFERENCE_CHIP_INVALID_CLASS,
  type ReferenceDisplay,
} from '../../reference-display.ts'
import {
  type ReferenceTarget,
  readReferenceDataAttributes,
  referenceDataAttributes,
} from '../../reference-tokens.ts'
import { type ComposerSegment, normalizeSegments } from './composer-doc.ts'
import { findMentionTrigger, type MentionTrigger } from './mention-search.ts'

export const REF_LABEL_ATTR = 'data-as-ref-label'
const SENTINEL_ATTR = 'data-as-sentinel'
const CHIP_SELECTOR = '[data-as-ref]'

export interface ChipContext {
  createChip: (target: ReferenceTarget) => HTMLSpanElement
}

const isSentinel = (node: Node): boolean =>
  node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).hasAttribute(SENTINEL_ATTR)

export const readChipTarget = (element: HTMLElement): ReferenceTarget | null =>
  readReferenceDataAttributes((name) => element.getAttribute(name))

/**
 * Builds a `contenteditable="false"` chip island. Blink keeps the caret out of it natively;
 * WKWebView does not, so `composer-chip-guard.ts` enforces atomic edits and caret snap-out.
 */
export const createChipElement = (
  doc: Document,
  target: ReferenceTarget,
  iconSvg: Element | null,
  display: ReferenceDisplay
): HTMLSpanElement => {
  const chip = doc.createElement('span')
  chip.contentEditable = 'false'
  chip.dataset.refKind = target.kind
  for (const [name, value] of Object.entries(referenceDataAttributes(target))) {
    chip.setAttribute(name, value)
  }
  if (iconSvg) {
    const icon = iconSvg.cloneNode(true) as Element
    icon.classList.add('mr-[3px]', 'inline-block', 'align-[-0.15em]')
    chip.appendChild(icon)
  }
  const label = doc.createElement('span')
  label.setAttribute(REF_LABEL_ATTR, '')
  label.textContent = display.label
  chip.appendChild(label)
  applyChipDisplay(chip, display)
  return chip
}

export const applyChipDisplay = (chip: HTMLElement, display: ReferenceDisplay): void => {
  const label = chip.querySelector(`[${REF_LABEL_ATTR}]`)
  if (label && label.textContent !== display.label) label.textContent = display.label
  const nextClass = display.missing ? REFERENCE_CHIP_INVALID_CLASS : REFERENCE_CHIP_CLASS
  if (chip.className !== nextClass) chip.className = nextClass
  if (display.missing) chip.setAttribute('data-ref-missing', 'true')
  else chip.removeAttribute('data-ref-missing')
}

/** Refreshes existing chip labels/validity in place. Never touches text nodes or selection. */
export const refreshChipDisplays = (
  host: HTMLElement,
  resolve: (target: ReferenceTarget) => ReferenceDisplay
): void => {
  for (const chip of Array.from(host.querySelectorAll<HTMLElement>(CHIP_SELECTOR))) {
    const target = readChipTarget(chip)
    if (target) applyChipDisplay(chip, resolve(target))
  }
}

const isEmptyLineBlock = (element: HTMLElement): boolean =>
  element.childNodes.length === 1 &&
  element.firstChild?.nodeType === Node.ELEMENT_NODE &&
  (element.firstChild as HTMLElement).tagName === 'BR'

const readLooseElement = (element: Node, out: ComposerSegment[]): void => {
  let seenContent = false
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out.push({ type: 'text', text: (child as Text).data })
      seenContent = true
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const el = child as HTMLElement
    if (isSentinel(el)) continue
    if (el.tagName === 'BR') {
      out.push({ type: 'text', text: '\n' })
      seenContent = true
      continue
    }
    const target = readChipTarget(el)
    if (target) {
      out.push({ type: 'ref', target })
      seenContent = true
      continue
    }
    const isBlock = el.tagName === 'DIV' || el.tagName === 'P'
    // `<div><br></div>` is how browsers encode an empty line after undo; the separator alone is it.
    if (isBlock && seenContent) out.push({ type: 'text', text: '\n' })
    if (!isEmptyLineBlock(el)) readLooseElement(el, out)
    if (isBlock) seenContent = true
  }
}

/**
 * Serializes a composer host (or a cloned selection fragment) back to canonical segments. The
 * loose-element branch keeps native undo/redo (which can restore `<div>`/`<br>` wrappers) lossless.
 */
export const readContainerSegments = (container: Node): ComposerSegment[] => {
  const out: ComposerSegment[] = []
  readLooseElement(container, out)
  return normalizeSegments(out)
}

const isEmptyHostDom = (host: HTMLElement): boolean => {
  const nodes = Array.from(host.childNodes).filter((node) => !isSentinel(node))
  if (nodes.length !== 1) return false
  const only = nodes[0]
  if (!only || only.nodeType !== Node.ELEMENT_NODE) return false
  const el = only as HTMLElement
  if (el.tagName === 'BR') return true
  return (el.tagName === 'DIV' || el.tagName === 'P') && isEmptyLineBlock(el)
}

/**
 * Serializes the live composer DOM back to canonical segments. Blink leaves a filler `<br>` (or
 * `<div><br></div>`) behind after select-all + Backspace; treating it as a newline would hide the
 * placeholder and persist a phantom blank line in the draft.
 */
export const readHostSegments = (host: HTMLElement): ComposerSegment[] =>
  isEmptyHostDom(host) ? [] : readContainerSegments(host)

const needsTrailingSentinel = (host: HTMLElement): boolean => {
  const nodes = Array.from(host.childNodes).filter((node) => !isSentinel(node))
  const last = nodes[nodes.length - 1]
  return Boolean(last && last.nodeType === Node.TEXT_NODE && (last as Text).data.endsWith('\n'))
}

/** Keeps a trailing `<br>` after a final newline so `pre-wrap` renders the empty last line. */
export const syncTrailingSentinel = (host: HTMLElement): void => {
  for (const node of Array.from(host.childNodes)) {
    if (isSentinel(node)) node.remove()
  }
  if (!needsTrailingSentinel(host)) return
  const br = host.ownerDocument.createElement('br')
  br.setAttribute(SENTINEL_ATTR, '')
  host.appendChild(br)
}

export const renderSegmentsToHost = (
  host: HTMLElement,
  segments: readonly ComposerSegment[],
  { createChip }: ChipContext
): void => {
  const doc = host.ownerDocument
  host.replaceChildren()
  for (const segment of segments) {
    if (segment.type === 'text') host.appendChild(doc.createTextNode(segment.text))
    else host.appendChild(createChip(segment.target))
  }
  syncTrailingSentinel(host)
}

export const placeCaretAtEnd = (host: HTMLElement): void => {
  const selection = host.ownerDocument.getSelection()
  if (!selection) return
  const range = host.ownerDocument.createRange()
  range.selectNodeContents(host)
  range.collapse(false)
  selection.removeAllRanges()
  selection.addRange(range)
}

export const getHostSelectionRange = (host: HTMLElement): Range | null => {
  const selection = host.ownerDocument.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  return host.contains(range.commonAncestorContainer) ? range : null
}

/** Inserts segments over `targetRange` (or the live selection) and leaves the caret after them. */
export const insertSegmentsAtRange = (
  host: HTMLElement,
  segments: readonly ComposerSegment[],
  { createChip }: ChipContext,
  targetRange?: Range
): void => {
  const selection = host.ownerDocument.getSelection()
  const range = targetRange ?? getHostSelectionRange(host)
  if (!selection || !range) return
  const doc = host.ownerDocument
  range.deleteContents()
  const fragment = doc.createDocumentFragment()
  let lastNode: Node | null = null
  for (const segment of normalizeSegments(segments)) {
    lastNode =
      segment.type === 'text' ? doc.createTextNode(segment.text) : createChip(segment.target)
    fragment.appendChild(lastNode)
  }
  if (!lastNode) return
  range.insertNode(fragment)
  // Anchor inside the trailing text node (or right after a chip) instead of calling
  // `host.normalize()`, which merges text nodes and invalidates a child-index boundary.
  const after = doc.createRange()
  if (lastNode.nodeType === Node.TEXT_NODE) {
    after.setStart(lastNode, (lastNode as Text).data.length)
  } else {
    after.setStartAfter(lastNode)
  }
  after.collapse(true)
  selection.removeAllRanges()
  selection.addRange(after)
  syncTrailingSentinel(host)
}

export interface HostTrigger {
  trigger: MentionTrigger
  range: Range
}

const textRunBeforeCaret = (
  host: HTMLElement,
  range: Range
): { node: Text; end: number } | null => {
  const container = range.startContainer
  if (container.nodeType === Node.TEXT_NODE) {
    return { node: container as Text, end: range.startOffset }
  }
  if (container !== host) return null
  for (let index = range.startOffset - 1; index >= 0; index -= 1) {
    const sibling = host.childNodes[index]
    if (!sibling || isSentinel(sibling)) continue
    if (sibling.nodeType === Node.TEXT_NODE) {
      return { node: sibling as Text, end: (sibling as Text).data.length }
    }
    return null
  }
  return null
}

/**
 * Finds an active `@query` ending at a collapsed caret. Only the current text run is searched, so
 * a chip between `@` and the caret naturally closes the picker.
 */
export const findHostTrigger = (host: HTMLElement): HostTrigger | null => {
  const selection = getHostSelectionRange(host)
  if (!selection?.collapsed) return null
  const run = textRunBeforeCaret(host, selection)
  if (!run) return null
  const prefix = run.node.data.slice(0, run.end)
  const trigger = findMentionTrigger(prefix, prefix.length)
  if (!trigger) return null
  const range = host.ownerDocument.createRange()
  range.setStart(run.node, trigger.start)
  range.setEnd(run.node, run.end)
  return { trigger, range }
}
