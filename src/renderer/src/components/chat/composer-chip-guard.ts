/**
 * Pure atomicity rules for composer reference chips. WKWebView lets the caret step inside an
 * inline `contenteditable="false"` island (unlike Blink), so chip integrity is enforced at the
 * `beforeinput` and selection layers instead of trusting `contentEditable` alone.
 */

export type GuardInputKind =
  | 'delete-backward'
  | 'delete-forward'
  | 'delete-any'
  | 'insert'
  | 'other'

export interface GuardNode {
  readonly kind: 'text' | 'chip' | 'block'
  readonly parent: GuardNode | null
  readonly children: readonly GuardNode[]
  /** Character count for `text`/`chip`, child count for `block`. */
  readonly length: number
  /** Raw character data for `text` nodes, used to spot caret cushions. */
  readonly text?: string
  /** Non-content filler (the trailing-newline sentinel `<br>`), skipped when scanning siblings. */
  readonly ignored?: boolean
}

/**
 * Zero-width no-break space placed immediately before and after every chip. WebKit canonicalizes
 * an element boundary (and an empty text node) next to an inline `contenteditable="false"` island
 * back INTO that island, so a non-empty text node is the only stable caret position outside a chip.
 */
export const CUSHION = '﻿'

export const stripCushions = (text: string): string => text.replaceAll(CUSHION, '')

export const isCushionText = (text: string): boolean =>
  text.length > 0 && stripCushions(text) === ''

/**
 * Caret offset inside the text node adjacent to a chip that WebKit will not canonicalize back into
 * the chip: before its trailing cushion on the left (`0` for a pure cushion), and after its
 * leading cushion on the right (`length` for a pure cushion — offset `0` resolves into the chip).
 */
export const safeCushionCaretOffset = (data: string, side: 'before' | 'after'): number => {
  if (side === 'before') return data.endsWith(CUSHION) ? data.length - 1 : 0
  return data.startsWith(CUSHION) ? 1 : 0
}

export interface GuardPoint {
  readonly node: GuardNode
  readonly offset: number
}

export interface GuardSelection {
  readonly anchor: GuardPoint
  readonly focus: GuardPoint
  readonly collapsed: boolean
}

export type ChipGuardAction =
  | { type: 'allow' }
  | { type: 'remove-chip'; chip: GuardNode }
  | { type: 'move-caret'; chip: GuardNode; side: 'before' | 'after' }
  | { type: 'insert-outside'; chip: GuardNode; side: 'before' | 'after' }

const BACKWARD_DELETES = new Set([
  'deleteContentBackward',
  'deleteWordBackward',
  'deleteSoftLineBackward',
  'deleteHardLineBackward',
])

const FORWARD_DELETES = new Set([
  'deleteContentForward',
  'deleteWordForward',
  'deleteSoftLineForward',
  'deleteHardLineForward',
])

const ANY_DELETES = new Set([
  'deleteByCut',
  'deleteByDrag',
  'deleteContent',
  'deleteEntireSoftLine',
])

const INSERTS = new Set([
  'insertText',
  'insertCompositionText',
  'insertReplacementText',
  'insertFromPaste',
  'insertFromPasteAsQuotation',
  'insertFromDrop',
  'insertLineBreak',
  'insertParagraph',
  'insertTranspose',
])

export const classifyInputType = (inputType: string): GuardInputKind => {
  if (BACKWARD_DELETES.has(inputType)) return 'delete-backward'
  if (FORWARD_DELETES.has(inputType)) return 'delete-forward'
  if (ANY_DELETES.has(inputType)) return 'delete-any'
  if (INSERTS.has(inputType)) return 'insert'
  return 'other'
}

/** Nearest ancestor (or self) chip strictly inside `root`. */
export const findContainingChip = (point: GuardPoint, root: GuardNode): GuardNode | null => {
  let current: GuardNode | null = point.node
  while (current && current !== root) {
    if (current.kind === 'chip') return current
    current = current.parent
  }
  return null
}

const textOffsetInChip = (point: GuardPoint, chip: GuardNode): number => {
  if (point.node === chip) {
    let total = 0
    for (let i = 0; i < point.offset && i < chip.children.length; i += 1) {
      total += chip.children[i]?.length ?? 0
    }
    return total
  }
  let total = 0
  const walk = (node: GuardNode): boolean => {
    if (node === point.node) {
      total += point.offset
      return true
    }
    if (node.kind === 'text') {
      total += node.length
      return false
    }
    for (const child of node.children) {
      if (walk(child)) return true
    }
    return false
  }
  walk(chip)
  return total
}

/** Snaps a caret resting inside a chip to whichever outer edge is closer to its text offset. */
export const snapSideForChipPoint = (point: GuardPoint, chip: GuardNode): 'before' | 'after' =>
  textOffsetInChip(point, chip) * 2 <= chip.length ? 'before' : 'after'

const isSkippable = (node: GuardNode): boolean =>
  Boolean(node.ignored) ||
  (node.kind === 'text' && (node.length === 0 || isCushionText(node.text ?? '')))

const edgeChild = (node: GuardNode, direction: 'before' | 'after'): GuardNode | null => {
  const kids = node.children
  const step = direction === 'before' ? -1 : 1
  let index = direction === 'before' ? kids.length - 1 : 0
  while (index >= 0 && index < kids.length) {
    const child = kids[index]
    if (child && !isSkippable(child)) return child
    index += step
  }
  return null
}

const boundaryOf = (
  point: GuardPoint,
  direction: 'before' | 'after'
): { parent: GuardNode; index: number } | null => {
  const { node, offset } = point
  if (node.kind === 'text') {
    const atEdge = direction === 'before' ? offset === 0 : offset === node.length
    if (!atEdge || !node.parent) return null
    const index = node.parent.children.indexOf(node)
    return { parent: node.parent, index: direction === 'before' ? index : index + 1 }
  }
  if (node.kind === 'block') return { parent: node, index: offset }
  return null
}

const chipInsideEdge = (node: GuardNode, direction: 'before' | 'after'): GuardNode | null => {
  let current: GuardNode | null = node
  while (current && current.kind === 'block') current = edgeChild(current, direction)
  return current?.kind === 'chip' ? current : null
}

/**
 * Finds a chip immediately adjacent to a collapsed caret in `direction`, skipping sentinels and
 * empty text nodes and descending into block wrappers left behind by native undo.
 */
export const adjacentChip = (
  point: GuardPoint,
  direction: 'before' | 'after',
  root: GuardNode
): GuardNode | null => {
  let boundary = boundaryOf(point, direction)
  const step = direction === 'before' ? -1 : 1
  while (boundary) {
    const { parent, index } = boundary
    const siblingIndex = direction === 'before' ? index - 1 : index
    const sibling = parent.children[siblingIndex]
    if (sibling) {
      if (!isSkippable(sibling)) return chipInsideEdge(sibling, direction)
      boundary = { parent, index: index + step }
      continue
    }
    if (parent === root || !parent.parent) return null
    const parentIndex = parent.parent.children.indexOf(parent)
    boundary = { parent: parent.parent, index: step > 0 ? parentIndex + 1 : parentIndex }
  }
  return null
}

/**
 * A caret resting inside a pure-cushion text node is logically at the chip's edge. Deleting the
 * invisible cushion would look like a dead keystroke, so remove the whole chip instead.
 */
const cushionAdjacentChip = (
  point: GuardPoint,
  kind: GuardInputKind,
  root: GuardNode
): GuardNode | null => {
  const { node, offset } = point
  if (node.kind !== 'text' || !isCushionText(node.text ?? '')) return null
  if (kind !== 'delete-forward' && offset === node.length) {
    const before = adjacentChip({ node, offset: 0 }, 'before', root)
    if (before) return before
  }
  if (kind !== 'delete-backward' && offset === 0) {
    const after = adjacentChip({ node, offset: node.length }, 'after', root)
    if (after) return after
  }
  return null
}

/**
 * Decides how the composer must intercept a `beforeinput` event so chips stay atomic. `allow`
 * means the browser's native edit cannot touch chip internals.
 */
export const resolveChipGuard = (
  inputType: string,
  selection: GuardSelection,
  root: GuardNode
): ChipGuardAction => {
  const kind = classifyInputType(inputType)
  if (kind === 'other') return { type: 'allow' }
  const anchorChip = findContainingChip(selection.anchor, root)
  const focusChip = selection.collapsed ? null : findContainingChip(selection.focus, root)
  const inside = anchorChip ?? focusChip
  if (inside) {
    if (kind === 'insert') {
      const side = snapSideForChipPoint(selection.anchor, inside)
      return { type: 'move-caret', chip: inside, side }
    }
    return { type: 'remove-chip', chip: inside }
  }
  if (!selection.collapsed) return { type: 'allow' }
  if (kind === 'insert') {
    // WKWebView inserts natively at an element boundary into the adjacent inline
    // `contenteditable="false"` chip; a caret already inside a text node is safe.
    if (selection.anchor.node.kind !== 'block') return { type: 'allow' }
    const after = adjacentChip(selection.anchor, 'after', root)
    if (after) return { type: 'insert-outside', chip: after, side: 'before' }
    const before = adjacentChip(selection.anchor, 'before', root)
    if (before) return { type: 'insert-outside', chip: before, side: 'after' }
    return { type: 'allow' }
  }
  const cushion = cushionAdjacentChip(selection.anchor, kind, root)
  if (cushion) return { type: 'remove-chip', chip: cushion }
  if (kind !== 'delete-forward') {
    const before = adjacentChip(selection.anchor, 'before', root)
    if (before) return { type: 'remove-chip', chip: before }
  }
  if (kind !== 'delete-backward') {
    const after = adjacentChip(selection.anchor, 'after', root)
    if (after) return { type: 'remove-chip', chip: after }
  }
  return { type: 'allow' }
}
