import type { EditorState, Extension } from '@codemirror/state'
import { type EditorView, ViewPlugin } from '@codemirror/view'

// Minimal structural DOM surface (keeps caret-boundary logic testable without a browser DOM).
export interface CaretNodeLike {
  readonly nodeType: number
  readonly nodeName?: string
  readonly childNodes: ArrayLike<CaretNodeLike>
  readonly parentNode: CaretNodeLike | null
  readonly length?: number
  getAttribute?: (name: string) => string | null
  readonly classList?: { contains: (name: string) => boolean } | null
}

export interface CaretBoundary<T extends CaretNodeLike = CaretNodeLike> {
  node: T
  offset: number
}

export interface SelectionLike<T extends CaretNodeLike = CaretNodeLike> {
  readonly rangeCount: number
  readonly anchorNode: T | null
  readonly anchorOffset: number
  readonly focusNode: T | null
  readonly focusOffset: number
  collapse: (node: unknown, offset: number) => void
}

export interface InsertCaretEventLike {
  readonly inputType?: string
  readonly isComposing?: boolean
}

export type CaretNormalizationResult =
  | 'normalized'
  | 'skipped-state'
  | 'skipped-selection'
  | 'skipped-boundary'
  | 'skipped-position-mismatch'

const ELEMENT_NODE = 1
const TEXT_NODE = 3

// CM6 emits internal buffers/markers and our composer emits non-editable islands (chips,
// checkbox/bullet widgets, placeholders, hidden markers) that must never host a text caret.
const NON_CARET_CLASSES = new Set(['cm-widgetBuffer', 'cm-placeholder', 'as-composer-task'])

export const isNonCaretElement = (node: CaretNodeLike): boolean => {
  if (node.nodeType !== ELEMENT_NODE) return false
  const attr = (name: string) => node.getAttribute?.(name) ?? null
  if (attr('contenteditable') === 'false') return true
  if (attr('aria-hidden') === 'true') return true
  if (attr('data-composer-widget') !== null || attr('data-as-ref') !== null) return true
  if (attr('data-md-hidden') !== null) return true
  const style = attr('style') ?? ''
  if (/display\s*:\s*none/.test(style)) return true
  const list = node.classList
  if (list) {
    for (const name of NON_CARET_CLASSES) {
      if (list.contains(name)) return true
    }
  }
  return false
}

const childAt = <T extends CaretNodeLike>(node: T, index: number): T | null =>
  (node.childNodes[index] as T | undefined) ?? null

const textLength = (node: CaretNodeLike): number => node.length ?? 0

// Descend for a trailing (side=1) or leading (side=-1) text boundary without crossing widgets,
// hidden/non-editable subtrees, or hard breaks (<br>).
const findTextBoundary = <T extends CaretNodeLike>(
  start: T,
  side: 1 | -1
): CaretBoundary<T> | null => {
  let node = start
  for (let depth = 0; depth < 32; depth += 1) {
    if (node.nodeType === TEXT_NODE) {
      return { node, offset: side === 1 ? textLength(node) : 0 }
    }
    if (node.nodeType !== ELEMENT_NODE || isNonCaretElement(node)) return null
    if (isLineBreakElement(node)) return null
    const { childNodes } = node
    if (childNodes.length === 0) return null
    const index = side === 1 ? childNodes.length - 1 : 0
    const child = childAt(node, index)
    if (!child) return null
    node = child
  }
  return null
}

const isLineBreakElement = (node: CaretNodeLike): boolean =>
  node.nodeType === ELEMENT_NODE && node.nodeName?.toUpperCase() === 'BR'

export const isElementAnchoredCaret = <T extends CaretNodeLike>(
  selection: SelectionLike<T>
): boolean => {
  if (selection.rangeCount !== 1) return false
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  if (!anchorNode || !focusNode) return false
  if (anchorNode !== focusNode || anchorOffset !== focusOffset) return false
  return anchorNode.nodeType === ELEMENT_NODE
}

// For an element-anchored caret `(el, childIndex)`, return an equivalent text-node boundary at the
// same child gap (prefer the trailing boundary of the preceding child — WebKit leaves carets at
// `(line, 1)` after inserting the first character — else the leading boundary of the next child).
export const resolveElementCaretBoundary = <T extends CaretNodeLike>(
  element: T,
  offset: number
): CaretBoundary<T> | null => {
  if (element.nodeType !== ELEMENT_NODE) return null
  if (offset < 0 || offset > element.childNodes.length) return null
  if (offset > 0) {
    const prev = childAt(element, offset - 1)
    if (prev && !isLineBreakElement(prev)) {
      const boundary = findTextBoundary(prev, 1)
      if (boundary) return boundary
    }
  }
  if (offset < element.childNodes.length) {
    const next = childAt(element, offset)
    if (next && !isLineBreakElement(next)) {
      const boundary = findTextBoundary(next, -1)
      if (boundary) return boundary
    }
  }
  return null
}

export const canNormalizeInsertCaret = (
  event: InsertCaretEventLike,
  viewState: {
    readonly composing: boolean
    readonly compositionStarted: boolean
    readonly readOnly: boolean
    readonly editable: boolean
    readonly focused: boolean
    readonly fieldComposing: boolean
  }
): boolean =>
  event.inputType === 'insertText' &&
  event.isComposing !== true &&
  !viewState.composing &&
  !viewState.compositionStarted &&
  !viewState.readOnly &&
  viewState.editable &&
  viewState.focused &&
  !viewState.fieldComposing

// Normalize a WebKit element-anchored caret (observed after empty->text DOM swaps) to its equivalent
// text-node boundary before native insertion. Never mutates the DOM/doc, never calls
// preventDefault/stopPropagation, never dispatches transactions, and bails (fail-closed) unless the
// public DOM->doc mapping stays identical.
export const normalizeInsertCaret = <T extends CaretNodeLike>(
  selection: SelectionLike<T> | null,
  isInsideContent: (node: T) => boolean,
  posFromDOM: (node: T, offset: number) => number,
  event: InsertCaretEventLike,
  viewState: Parameters<typeof canNormalizeInsertCaret>[1]
): CaretNormalizationResult => {
  if (!canNormalizeInsertCaret(event, viewState)) return 'skipped-state'
  if (!selection || !isElementAnchoredCaret(selection)) return 'skipped-selection'
  const anchor = selection.anchorNode as T
  if (!isInsideContent(anchor)) return 'skipped-selection'
  const boundary = resolveElementCaretBoundary(anchor, selection.anchorOffset)
  if (!boundary) return 'skipped-boundary'
  const before = posFromDOM(anchor, selection.anchorOffset)
  const after = posFromDOM(boundary.node, boundary.offset)
  if (before !== after) return 'skipped-position-mismatch'
  selection.collapse(boundary.node, boundary.offset)
  return 'normalized'
}

type SelectionCapableRoot = { nodeType: number; getSelection?: () => Selection | null }

const getRootSelection = (view: EditorView): Selection | null => {
  // Non-standard ShadowRoot.getSelection (WebKit) via structural check; document fallback otherwise.
  const root = view.root as unknown as SelectionCapableRoot
  if (root.nodeType === 11 && typeof root.getSelection === 'function') return root.getSelection()
  return view.dom.ownerDocument?.getSelection() ?? null
}

export const composerInsertCaretNormalizer = (options: {
  isFieldComposing?: (state: EditorState) => boolean
}): Extension =>
  ViewPlugin.define((view) => {
    const onBeforeInput = (event: Event) => {
      const inputEvent = event as InputEvent
      const selection = getRootSelection(view)
      normalizeInsertCaret(
        selection as unknown as SelectionLike<CaretNodeLike> | null,
        (node) => view.contentDOM.contains(node as unknown as globalThis.Node),
        (node, offset) => view.posAtDOM(node as unknown as globalThis.Node, offset),
        { inputType: inputEvent.inputType, isComposing: inputEvent.isComposing },
        {
          composing: view.composing,
          compositionStarted: view.compositionStarted,
          readOnly: view.state.readOnly,
          editable: view.contentDOM.isContentEditable,
          focused: view.hasFocus,
          fieldComposing: options.isFieldComposing?.(view.state) ?? false,
        }
      )
    }
    // Capture phase on contentDOM runs before CM6's own (bubble) input bookkeeping and before the
    // browser mutates the DOM; selection normalization only (zero event consumption).
    view.contentDOM.addEventListener('beforeinput', onBeforeInput, true)
    return {
      destroy: () => view.contentDOM.removeEventListener('beforeinput', onBeforeInput, true),
    }
  })
