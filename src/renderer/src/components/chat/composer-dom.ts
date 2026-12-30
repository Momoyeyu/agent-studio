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
import { CUSHION, isCushionText, stripCushions } from './composer-chip-guard.ts'
import { type ComposerSegment, normalizeSegments } from './composer-doc.ts'
import { findMentionTrigger, type MentionTrigger } from './mention-search.ts'
import { isVoicePartialElement, VOICE_PARTIAL_ATTR } from './voice-provisional-span.ts'

export const REF_LABEL_ATTR = 'data-as-ref-label'
const SENTINEL_ATTR = 'data-as-sentinel'
const CHIP_SELECTOR = '[data-as-ref]'
const CUSHIONED_ISLAND_SELECTOR = `${CHIP_SELECTOR}, [${VOICE_PARTIAL_ATTR}]`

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

const isLineBlock = (node: Node | null): boolean =>
  node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P')

const readLooseElement = (element: Node, out: ComposerSegment[], live = false): void => {
  let seenContent = false
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = stripCushions((child as Text).data)
      if (!text) continue
      out.push({ type: 'text', text })
      seenContent = true
      continue
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue
    const el = child as HTMLElement
    if (isSentinel(el) || isVoicePartialElement(el)) continue
    if (el.tagName === 'BR') {
      // WebKit leaves a filler after replacing a leading @ query with a chip.
      // A following paragraph already supplies the break. Clipboard fragments
      // can legitimately end in a BR, so only drop a terminal filler in a live editor.
      if (isLineBlock(el.nextSibling) || (live && !el.nextSibling)) {
        seenContent = true
        continue
      }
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
    const isBlock = isLineBlock(el)
    // `<div><br></div>` is how browsers encode an empty line after undo; the separator alone is it.
    if (isBlock && seenContent) out.push({ type: 'text', text: '\n' })
    if (!isEmptyLineBlock(el)) readLooseElement(el, out, live)
    if (isBlock) seenContent = true
  }
}

/**
 * Serializes a composer host (or a cloned selection fragment) back to canonical segments. The
 * loose-element branch keeps native undo/redo (which can restore `<div>`/`<br>` wrappers) lossless.
 */
export const readContainerSegments = (container: Node, live = false): ComposerSegment[] => {
  const out: ComposerSegment[] = []
  readLooseElement(container, out, live)
  return normalizeSegments(out)
}

const isCushionNode = (node: Node): boolean =>
  node.nodeType === Node.TEXT_NODE && isCushionText((node as Text).data)

const isEmptyHostDom = (host: HTMLElement): boolean => {
  const nodes = Array.from(host.childNodes).filter(
    (node) => !isSentinel(node) && !isCushionNode(node) && !isVoicePartialElement(node)
  )
  if (nodes.length === 0) return true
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
  isEmptyHostDom(host) ? [] : readContainerSegments(host, true)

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

const isNonEmptyText = (node: Node | null): node is Text =>
  Boolean(node && node.nodeType === Node.TEXT_NODE && (node as Text).data.length > 0)

/**
 * Guarantees a non-empty text node on both sides of every chip (and live voice-partial span) so
 * WebKit's `VisiblePosition` canonicalization always has a caret stop outside the island.
 * Insert-only by design: removing leftover cushions with raw DOM calls detaches nodes referenced
 * by WebKit's native undo stack.
 */
export const syncChipCushions = (host: HTMLElement): void => {
  const doc = host.ownerDocument
  for (const chip of Array.from(host.querySelectorAll<HTMLElement>(CUSHIONED_ISLAND_SELECTOR))) {
    const parent = chip.parentNode
    if (!parent) continue
    if (!isNonEmptyText(chip.previousSibling)) {
      parent.insertBefore(doc.createTextNode(CUSHION), chip)
    }
    if (!isNonEmptyText(chip.nextSibling)) {
      parent.insertBefore(doc.createTextNode(CUSHION), chip.nextSibling)
    }
  }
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
  syncChipCushions(host)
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
  syncChipCushions(host)
  syncTrailingSentinel(host)
}

/**
 * Locates `needle` inside a single text run of `host`, ignoring chip cushions and provisional voice
 * spans. Staying within one text node guarantees the range can never swallow an `@` chip.
 */
export const findHostTextRange = (host: HTMLElement, needle: string): Range | null => {
  if (!needle) return null
  const walker = host.ownerDocument.createTreeWalker(host)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType !== Node.TEXT_NODE) continue
    const text = node as Text
    if (text.parentNode && isVoicePartialElement(text.parentNode)) continue
    const index = stripCushions(text.data).indexOf(needle)
    if (index < 0) continue
    const range = host.ownerDocument.createRange()
    range.setStart(text, rawOffsetFor(text.data, index))
    range.setEnd(text, rawOffsetFor(text.data, index + needle.length))
    return range
  }
  return null
}

/** Replaces a single-text-node range in place when `execCommand` is unavailable; caret after `text`. */
export const spliceTextRange = (range: Range, text: string): void => {
  const node = range.startContainer
  if (node.nodeType !== Node.TEXT_NODE || node !== range.endContainer) return
  const textNode = node as Text
  const caret = range.startOffset + text.length
  textNode.data =
    textNode.data.slice(0, range.startOffset) + text + textNode.data.slice(range.endOffset)
  const doc = textNode.ownerDocument
  const selection = doc?.getSelection()
  if (!doc || !selection) return
  const after = doc.createRange()
  after.setStart(textNode, caret)
  after.collapse(true)
  selection.removeAllRanges()
  selection.addRange(after)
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

/** Maps an index in cushion-stripped text back to its raw DOM offset inside the same text node. */
export const rawOffsetFor = (raw: string, strippedOffset: number): number => {
  let seen = 0
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] === CUSHION) continue
    if (seen === strippedOffset) return index
    seen += 1
  }
  return raw.length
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
  const rawPrefix = run.node.data.slice(0, run.end)
  const prefix = stripCushions(rawPrefix)
  const trigger = findMentionTrigger(prefix, prefix.length)
  if (!trigger) return null
  const range = host.ownerDocument.createRange()
  range.setStart(run.node, rawOffsetFor(rawPrefix, trigger.start))
  range.setEnd(run.node, run.end)
  return { trigger, range }
}
