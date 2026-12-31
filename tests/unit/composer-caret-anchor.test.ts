import { describe, expect, it, vi } from 'vitest'
import {
  type CaretNodeLike,
  canNormalizeInsertCaret,
  isElementAnchoredCaret,
  isNonCaretElement,
  normalizeInsertCaret,
  resolveElementCaretBoundary,
  type SelectionLike,
} from '../../src/renderer/src/components/chat/composer-caret-anchor.ts'

interface FakeNode extends CaretNodeLike {
  readonly label: string
}

const attrsNode = (
  nodeName: string,
  children: FakeNode[],
  attrs: Record<string, string> = {},
  classes: string[] = []
): FakeNode => {
  const node: FakeNode = {
    nodeType: 1,
    nodeName: nodeName.toUpperCase(),
    label: nodeName,
    childNodes: [],
    parentNode: null,
    getAttribute: (name) => attrs[name] ?? null,
    classList: { contains: (c) => classes.includes(c) },
  }
  for (const child of children) {
    Object.defineProperty(child, 'parentNode', { value: node, configurable: true })
    ;(node.childNodes as FakeNode[]).push(child)
  }
  return node
}

const textNode = (text: string, label = text): FakeNode => ({
  nodeType: 3,
  nodeName: '#text',
  label,
  childNodes: [],
  parentNode: null,
  length: text.length,
})

const caretSelection = (
  node: FakeNode | null,
  offset: number,
  focus?: FakeNode | null,
  focusOffset = offset
) => {
  const collapse = vi.fn()
  const selection: SelectionLike<FakeNode> = {
    rangeCount: node ? 1 : 0,
    anchorNode: node,
    anchorOffset: offset,
    focusNode: focus === undefined ? node : focus,
    focusOffset,
    collapse,
  }
  return { selection, collapse }
}

const cleanView = {
  composing: false,
  compositionStarted: false,
  readOnly: false,
  editable: true,
  focused: true,
  fieldComposing: false,
}

describe('composer insert-caret normalization (#34)', () => {
  it('maps WebKit (line, 1) after single text child to that text node end, and nested spans/text', () => {
    const first = textNode('草')
    const line = attrsNode('div', [first], {}, ['cm-line'])
    expect(resolveElementCaretBoundary(line, 1)).toEqual({ node: first, offset: 1 })
    expect(resolveElementCaretBoundary(line, 0)).toEqual({ node: first, offset: 0 })

    const inner = textNode('abc')
    const span = attrsNode('span', [inner])
    const trailing = textNode('de')
    const line2 = attrsNode('div', [span, trailing])
    expect(resolveElementCaretBoundary(line2, 1)).toEqual({ node: inner, offset: 3 })
    // Child index between elements falls back to leading boundary when the preceding child is non-editable.
    const marker = attrsNode('span', [textNode('**')], { contenteditable: 'false' })
    const line3 = attrsNode('div', [marker, trailing])
    expect(resolveElementCaretBoundary(line3, 1)).toEqual({ node: trailing, offset: 0 })
    // Empty line with only <br> (or placeholder widget) yields no boundary (fail-closed).
    expect(resolveElementCaretBoundary(attrsNode('div', [attrsNode('br', [])]), 0)).toBeNull()
    expect(resolveElementCaretBoundary(attrsNode('div', [attrsNode('br', [])]), 1)).toBeNull()
    expect(resolveElementCaretBoundary(line, -1)).toBeNull()
    expect(resolveElementCaretBoundary(line, 5)).toBeNull()
    expect(resolveElementCaretBoundary(first, 0)).toBeNull()
  })

  it('recognizes non-caret islands (chips, widgets, placeholders, buffers, hidden/aria-hidden nodes)', () => {
    expect(isNonCaretElement(attrsNode('span', [], { contenteditable: 'false' }))).toBe(true)
    expect(isNonCaretElement(attrsNode('span', [], { 'data-as-ref': 'node' }))).toBe(true)
    expect(isNonCaretElement(attrsNode('span', [], { 'data-composer-widget': 'task' }))).toBe(true)
    expect(isNonCaretElement(attrsNode('img', [], {}, ['cm-widgetBuffer']))).toBe(true)
    expect(isNonCaretElement(attrsNode('span', [], { 'aria-hidden': 'true' }))).toBe(true)
    expect(isNonCaretElement(attrsNode('span', [], { style: 'display: none' }))).toBe(true)
    expect(isNonCaretElement(attrsNode('span', [], {}, ['as-md-strong']))).toBe(false)
    expect(isNonCaretElement(textNode('x'))).toBe(false)
    // Never descends into a chip island to host a text caret.
    const chip = attrsNode('span', [textNode('@node')], {
      contenteditable: 'false',
      'data-as-ref': 'node',
    })
    expect(resolveElementCaretBoundary(attrsNode('div', [chip]), 1)).toBeNull()
  })

  it('detects element-anchored collapsed carets only (single range, same endpoint, element anchor)', () => {
    const line = attrsNode('div', [textNode('草')])
    const t = line.childNodes[0] as FakeNode
    expect(isElementAnchoredCaret(caretSelection(line, 1).selection)).toBe(true)
    expect(isElementAnchoredCaret(caretSelection(t, 1).selection)).toBe(false)
    expect(isElementAnchoredCaret(caretSelection(line, 0, line, 1).selection)).toBe(false)
    expect(isElementAnchoredCaret(caretSelection(line, 1, t, 1).selection)).toBe(false)
    expect(isElementAnchoredCaret(caretSelection(null, 0).selection)).toBe(false)
  })

  it('gates to plain (non-composing) editable insertText on a focused editor (composition neutrality)', () => {
    expect(canNormalizeInsertCaret({ inputType: 'insertText' }, cleanView)).toBe(true)
    expect(canNormalizeInsertCaret({ inputType: 'insertText', isComposing: true }, cleanView)).toBe(
      false
    )
    expect(canNormalizeInsertCaret({ inputType: 'insertCompositionText' }, cleanView)).toBe(false)
    for (const inputType of [
      'insertFromPaste',
      'deleteContentBackward',
      'insertLineBreak',
      'insertReplacementText',
      'historyUndo',
    ]) {
      expect(canNormalizeInsertCaret({ inputType }, cleanView)).toBe(false)
    }
    for (const key of ['composing', 'compositionStarted', 'readOnly', 'fieldComposing'] as const) {
      expect(
        canNormalizeInsertCaret({ inputType: 'insertText' }, { ...cleanView, [key]: true })
      ).toBe(false)
    }
    expect(
      canNormalizeInsertCaret({ inputType: 'insertText' }, { ...cleanView, editable: false })
    ).toBe(false)
    expect(
      canNormalizeInsertCaret({ inputType: 'insertText' }, { ...cleanView, focused: false })
    ).toBe(false)
  })

  it('normalizes only when the DOM->doc position stays identical (fail-closed on mismatch/outside content)', () => {
    const first = textNode('草')
    const line = attrsNode('div', [first])
    const positions = new Map<string, number>([
      ['div:1', 1],
      ['草:1', 1],
    ])
    const lookup = (node: FakeNode, offset: number) =>
      positions.get(`${node.label}:${offset}`) ?? -1
    const { selection, collapse } = caretSelection(line, 1)
    expect(
      normalizeInsertCaret(selection, () => true, lookup, { inputType: 'insertText' }, cleanView)
    ).toBe('normalized')
    expect(collapse).toHaveBeenCalledWith(first, 1)

    const mismatch = caretSelection(line, 1)
    expect(
      normalizeInsertCaret(
        mismatch.selection,
        () => true,
        (node) => (node.nodeType === 3 ? 0 : 1),
        { inputType: 'insertText' },
        cleanView
      )
    ).toBe('skipped-position-mismatch')
    expect(mismatch.collapse).not.toHaveBeenCalled()

    const outside = caretSelection(line, 1)
    expect(
      normalizeInsertCaret(
        outside.selection,
        () => false,
        lookup,
        { inputType: 'insertText' },
        cleanView
      )
    ).toBe('skipped-selection')
    expect(outside.collapse).not.toHaveBeenCalled()

    const composing = caretSelection(line, 1)
    expect(
      normalizeInsertCaret(
        composing.selection,
        () => true,
        lookup,
        { inputType: 'insertText' },
        { ...cleanView, fieldComposing: true }
      )
    ).toBe('skipped-state')
    expect(composing.collapse).not.toHaveBeenCalled()
    expect(
      normalizeInsertCaret(null, () => true, lookup, { inputType: 'insertText' }, cleanView)
    ).toBe('skipped-selection')
  })
})
