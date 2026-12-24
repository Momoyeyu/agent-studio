import { REF_DATA_ATTR } from '../../reference-tokens.ts'
import {
  type ChipGuardAction,
  findContainingChip,
  type GuardNode,
  type GuardPoint,
  type GuardSelection,
  resolveChipGuard,
  snapSideForChipPoint,
} from './composer-chip-guard.ts'

const SENTINEL_ATTR = 'data-as-sentinel'

interface GuardDomView {
  toGuard: (node: Node) => GuardNode
  toDom: (guard: GuardNode) => Node | null
}

const guardKindOf = (node: Node): GuardNode['kind'] => {
  if (node.nodeType === Node.TEXT_NODE) return 'text'
  if (node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(REF_DATA_ATTR)) {
    return 'chip'
  }
  return 'block'
}

const isSentinelNode = (node: Node): boolean =>
  node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(SENTINEL_ATTR)

const createGuardDomView = (host: HTMLElement): GuardDomView => {
  const forward = new WeakMap<Node, GuardNode>()
  const reverse = new WeakMap<GuardNode, Node>()
  const wrap = (node: Node): GuardNode => {
    const cached = forward.get(node)
    if (cached) return cached
    const kind = guardKindOf(node)
    const view: GuardNode = {
      kind,
      ignored: isSentinelNode(node),
      get parent() {
        const parent = node.parentNode
        return parent && host.contains(parent) ? wrap(parent) : null
      },
      get children() {
        return kind === 'text' ? [] : Array.from(node.childNodes).map(wrap)
      },
      get length() {
        return (node.textContent ?? '').length
      },
    }
    forward.set(node, view)
    reverse.set(view, node)
    return view
  }
  return { toGuard: wrap, toDom: (guard) => reverse.get(guard) ?? null }
}

const chipBoundary = (
  chip: HTMLElement,
  side: 'before' | 'after'
): { node: Node; offset: number } | null => {
  const parent = chip.parentNode
  if (!parent) return null
  const index = Array.from(parent.childNodes).indexOf(chip)
  if (index < 0) return null
  return { node: parent, offset: side === 'before' ? index : index + 1 }
}

const placeCaretBesideChip = (doc: Document, chip: HTMLElement, side: 'before' | 'after'): void => {
  const selection = doc.getSelection()
  const boundary = chipBoundary(chip, side)
  if (!selection || !boundary) return
  const range = doc.createRange()
  range.setStart(boundary.node, boundary.offset)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
}

const execDelete = (doc: Document): boolean => {
  try {
    return typeof doc.execCommand === 'function' && doc.execCommand('delete', false)
  } catch {
    return false
  }
}

/** Removes the whole chip via `execCommand('delete')` when possible so native undo restores it. */
const removeChip = (doc: Document, chip: HTMLElement): void => {
  const selection = doc.getSelection()
  const fallback = chipBoundary(chip, 'before')
  if (selection) {
    const range = doc.createRange()
    range.selectNode(chip)
    selection.removeAllRanges()
    selection.addRange(range)
    if (execDelete(doc) && !chip.isConnected) return
  }
  if (!chip.isConnected) return
  chip.remove()
  if (!selection || !fallback?.node.isConnected) return
  const range = doc.createRange()
  range.setStart(fallback.node, Math.min(fallback.offset, fallback.node.childNodes.length))
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
}

const readGuardSelection = (
  host: HTMLElement,
  selection: Selection,
  view: GuardDomView
): GuardSelection | null => {
  const { anchorNode, focusNode } = selection
  if (!anchorNode || !focusNode) return null
  if (!host.contains(anchorNode) || !host.contains(focusNode)) return null
  return {
    anchor: { node: view.toGuard(anchorNode), offset: selection.anchorOffset },
    focus: { node: view.toGuard(focusNode), offset: selection.focusOffset },
    collapsed: selection.isCollapsed,
  }
}

const placeCaret = (doc: Document, node: Node, offset: number): void => {
  const selection = doc.getSelection()
  if (!selection) return
  const range = doc.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
}

const execInsertText = (doc: Document, data: string): boolean => {
  try {
    return typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, data)
  } catch {
    return false
  }
}

const ensureTextBesideChip = (chip: HTMLElement, side: 'before' | 'after'): Text => {
  const sibling = side === 'before' ? chip.previousSibling : chip.nextSibling
  if (sibling?.nodeType === Node.TEXT_NODE) return sibling as Text
  const text = chip.ownerDocument.createTextNode('')
  chip.parentNode?.insertBefore(text, side === 'before' ? chip : chip.nextSibling)
  return text
}

/**
 * Moves the caret into a text node on `side` of `chip` and inserts `data` there via
 * `execCommand('insertText')` so the edit stays on the native undo stack.
 */
const insertOutsideChip = (
  doc: Document,
  chip: HTMLElement,
  side: 'before' | 'after',
  data: string | null
): void => {
  const text = ensureTextBesideChip(chip, side)
  placeCaret(doc, text, side === 'before' ? text.data.length : 0)
  if (!data) return
  if (execInsertText(doc, data)) return
  const inserted = doc.createTextNode(data)
  text.parentNode?.insertBefore(inserted, side === 'before' ? text.nextSibling : text)
  placeCaret(doc, inserted, inserted.data.length)
}

const applyChipGuardAction = (
  host: HTMLElement,
  view: GuardDomView,
  action: ChipGuardAction,
  data: string | null
) => {
  if (action.type === 'allow') return false
  const chip = view.toDom(action.chip)
  if (!(chip instanceof HTMLElement)) return false
  if (action.type === 'remove-chip') {
    removeChip(host.ownerDocument, chip)
    return true
  }
  if (action.type === 'insert-outside') {
    insertOutsideChip(host.ownerDocument, chip, action.side, data)
    return true
  }
  placeCaretBesideChip(host.ownerDocument, chip, action.side)
  return false
}

const snapTarget = (
  host: HTMLElement,
  view: GuardDomView,
  point: GuardPoint
): { node: Node; offset: number } | null => {
  const guardChip = findContainingChip(point, view.toGuard(host))
  if (!guardChip) return { node: view.toDom(point.node) ?? host, offset: point.offset }
  const chip = view.toDom(guardChip)
  if (!(chip instanceof HTMLElement)) return null
  return chipBoundary(chip, snapSideForChipPoint(point, guardChip))
}

/** Moves any selection endpoint resting inside a chip to that chip's nearest outer edge. */
export const snapSelectionOutOfChips = (host: HTMLElement): boolean => {
  const selection = host.ownerDocument.getSelection()
  if (!selection || selection.rangeCount === 0) return false
  const view = createGuardDomView(host)
  const guardSelection = readGuardSelection(host, selection, view)
  if (!guardSelection) return false
  const root = view.toGuard(host)
  if (
    !findContainingChip(guardSelection.anchor, root) &&
    !findContainingChip(guardSelection.focus, root)
  ) {
    return false
  }
  const anchor = snapTarget(host, view, guardSelection.anchor)
  const focus = snapTarget(host, view, guardSelection.focus)
  if (!anchor || !focus) return false
  if (selection.isCollapsed) {
    const range = host.ownerDocument.createRange()
    range.setStart(anchor.node, anchor.offset)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    return true
  }
  try {
    selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset)
    return true
  } catch {
    return false
  }
}

export interface ComposerChipGuardOptions {
  isComposing: () => boolean
  onMutated: () => void
}

/**
 * Enforces chip atomicity on the composer host: intercepts `beforeinput` edits that would touch a
 * chip's interior and snaps the caret out of chips on `selectionchange`. Never mutates the DOM
 * while IME composition is active.
 */
export const attachComposerChipGuard = (
  host: HTMLElement,
  { isComposing, onMutated }: ComposerChipGuardOptions
): (() => void) => {
  let applying = false
  const resolveCurrentAction = (inputType: string) => {
    const selection = host.ownerDocument.getSelection()
    if (!selection) return null
    const view = createGuardDomView(host)
    const guardSelection = readGuardSelection(host, selection, view)
    if (!guardSelection) return null
    const action = resolveChipGuard(inputType, guardSelection, view.toGuard(host))
    return action.type === 'allow' ? null : { action, view }
  }
  const onBeforeInput = (event: Event) => {
    if (applying || isComposing() || event.defaultPrevented) return
    const inputEvent = event as InputEvent
    if (typeof inputEvent.inputType !== 'string') return
    const resolved = resolveCurrentAction(inputEvent.inputType)
    if (!resolved) return
    event.preventDefault()
    applying = true
    try {
      if (applyChipGuardAction(host, resolved.view, resolved.action, inputEvent.data)) onMutated()
    } finally {
      applying = false
    }
  }
  // Runs on the host before React's delegated `onCompositionStart` sets `composingRef`, so a
  // composition started at an element boundary lands in a real text node instead of the chip.
  const onCompositionStart = () => {
    if (applying || isComposing()) return
    const resolved = resolveCurrentAction('insertText')
    if (resolved?.action.type !== 'insert-outside') return
    const chip = resolved.view.toDom(resolved.action.chip)
    if (!(chip instanceof HTMLElement)) return
    applying = true
    try {
      insertOutsideChip(host.ownerDocument, chip, resolved.action.side, null)
    } finally {
      applying = false
    }
  }
  const onSelectionChange = () => {
    if (applying || isComposing()) return
    snapSelectionOutOfChips(host)
  }
  const doc = host.ownerDocument
  host.addEventListener('beforeinput', onBeforeInput)
  host.addEventListener('compositionstart', onCompositionStart)
  doc.addEventListener('selectionchange', onSelectionChange)
  return () => {
    host.removeEventListener('beforeinput', onBeforeInput)
    host.removeEventListener('compositionstart', onCompositionStart)
    doc.removeEventListener('selectionchange', onSelectionChange)
  }
}
