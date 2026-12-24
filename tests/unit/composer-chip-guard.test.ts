import { describe, expect, it } from 'vitest'
import {
  adjacentChip,
  CUSHION,
  classifyInputType,
  type GuardNode,
  type GuardSelection,
  isCushionText,
  resolveChipGuard,
  safeCushionCaretOffset,
  snapSideForChipPoint,
  stripCushions,
} from '../../src/renderer/src/components/chat/composer-chip-guard.ts'
import { rawOffsetFor } from '../../src/renderer/src/components/chat/composer-dom.ts'

interface MutableNode {
  kind: GuardNode['kind']
  parent: MutableNode | null
  children: MutableNode[]
  length: number
  text?: string
  ignored?: boolean
}

const makeText = (value: string): MutableNode => ({
  kind: 'text',
  parent: null,
  children: [],
  length: value.length,
  text: value,
})

const makeBlock = (children: MutableNode[], ignored = false): MutableNode => {
  const node: MutableNode = {
    kind: 'block',
    parent: null,
    children,
    length: children.length,
    ignored,
  }
  for (const child of children) child.parent = node
  return node
}

/** Mirrors the live chip DOM: `<span data-as-ref><span data-as-ref-label>alpha</span></span>`. */
const makeChip = (label: string): { chip: MutableNode; labelNode: MutableNode } => {
  const labelNode = makeText(label)
  const inner = makeBlock([labelNode])
  const chip: MutableNode = {
    kind: 'chip',
    parent: null,
    children: [inner],
    length: label.length,
  }
  inner.parent = chip
  return { chip, labelNode }
}

const collapsed = (node: GuardNode, offset: number): GuardSelection => ({
  anchor: { node, offset },
  focus: { node, offset },
  collapsed: true,
})

describe('classifyInputType', () => {
  it('groups delete and insert inputTypes and ignores unrelated ones', () => {
    expect(classifyInputType('deleteContentBackward')).toBe('delete-backward')
    expect(classifyInputType('deleteWordForward')).toBe('delete-forward')
    expect(classifyInputType('deleteByCut')).toBe('delete-any')
    expect(classifyInputType('insertText')).toBe('insert')
    expect(classifyInputType('insertCompositionText')).toBe('insert')
    expect(classifyInputType('insertFromPaste')).toBe('insert')
    expect(classifyInputType('historyUndo')).toBe('other')
  })
})

describe('resolveChipGuard', () => {
  it('removes the whole chip on Backspace collapsed at its right edge', () => {
    const { chip } = makeChip('alpha')
    const tail = makeText(' ')
    const host = makeBlock([makeText('see '), chip, tail])

    expect(resolveChipGuard('deleteContentBackward', collapsed(host, 2), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentBackward', collapsed(tail, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('removes the whole chip on forward Delete collapsed at its left edge', () => {
    const { chip } = makeChip('alpha')
    const lead = makeText('x ')
    const host = makeBlock([lead, chip, makeText(' y')])

    expect(resolveChipGuard('deleteContentForward', collapsed(host, 1), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentForward', collapsed(lead, 2), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('blocks insertion inside a chip and snaps the caret to the nearest outer edge', () => {
    const { chip, labelNode } = makeChip('alpha')
    const host = makeBlock([chip])

    expect(resolveChipGuard('insertText', collapsed(labelNode, 5), host)).toEqual({
      type: 'move-caret',
      chip,
      side: 'after',
    })
    expect(resolveChipGuard('insertCompositionText', collapsed(labelNode, 0), host)).toEqual({
      type: 'move-caret',
      chip,
      side: 'before',
    })
    expect(resolveChipGuard('insertFromPaste', collapsed(labelNode, 4), host)).toEqual({
      type: 'move-caret',
      chip,
      side: 'after',
    })
  })

  it('removes the whole chip when deleting from inside it', () => {
    const { chip, labelNode } = makeChip('alpha')
    const host = makeBlock([chip])

    expect(resolveChipGuard('deleteContentBackward', collapsed(labelNode, 5), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentForward', collapsed(labelNode, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('treats word-delete adjacent to a chip as an atomic chip delete', () => {
    const { chip } = makeChip('alpha')
    const host = makeBlock([makeText('x '), chip, makeText(' y')])

    expect(resolveChipGuard('deleteWordBackward', collapsed(host, 2), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteWordForward', collapsed(host, 1), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('leaves ordinary text edits and unrelated inputTypes untouched', () => {
    const { chip } = makeChip('alpha')
    const lead = makeText('hello ')
    const host = makeBlock([lead, chip])

    expect(resolveChipGuard('deleteContentBackward', collapsed(lead, 3), host)).toEqual({
      type: 'allow',
    })
    expect(resolveChipGuard('deleteWordBackward', collapsed(lead, 6), host)).toEqual({
      type: 'allow',
    })
    expect(resolveChipGuard('deleteWordForward', collapsed(lead, 6), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('insertText', collapsed(host, 1), host)).toEqual({
      type: 'insert-outside',
      chip,
      side: 'before',
    })
    expect(resolveChipGuard('historyUndo', collapsed(host, 1), host)).toEqual({ type: 'allow' })
  })

  it('redirects typing at an element boundary immediately before a chip', () => {
    const { chip } = makeChip('alpha')
    const host = makeBlock([chip])

    expect(resolveChipGuard('insertText', collapsed(host, 0), host)).toEqual({
      type: 'insert-outside',
      chip,
      side: 'before',
    })
  })

  it('redirects typing at an element boundary immediately after a chip', () => {
    const { chip } = makeChip('alpha')
    const onlyChip = makeBlock([chip])
    const withTail = makeBlock([chip, makeText(' y')])

    expect(resolveChipGuard('insertText', collapsed(onlyChip, 1), onlyChip)).toEqual({
      type: 'insert-outside',
      chip,
      side: 'after',
    })
    expect(resolveChipGuard('insertText', collapsed(withTail, 1), withTail)).toEqual({
      type: 'insert-outside',
      chip,
      side: 'after',
    })
  })

  it('still allows typing inside an existing text node adjacent to a chip', () => {
    const { chip } = makeChip('alpha')
    const lead = makeText('see ')
    const tail = makeText(' y')
    const host = makeBlock([lead, chip, tail])

    expect(resolveChipGuard('insertText', collapsed(lead, 4), host)).toEqual({ type: 'allow' })
    expect(resolveChipGuard('insertText', collapsed(tail, 0), host)).toEqual({ type: 'allow' })
  })

  it('skips sentinels and empty text nodes and descends into undo block wrappers', () => {
    const { chip } = makeChip('alpha')
    const wrapper = makeBlock([chip])
    const sentinel = makeBlock([], true)
    const host = makeBlock([makeText(''), wrapper, sentinel])

    expect(adjacentChip({ node: host, offset: 3 }, 'before', host)).toBe(chip)
    expect(resolveChipGuard('deleteContentBackward', collapsed(host, 3), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentForward', collapsed(host, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('snaps an in-chip caret to the nearest edge by character offset', () => {
    const { chip, labelNode } = makeChip('alpha')
    expect(snapSideForChipPoint({ node: labelNode, offset: 0 }, chip)).toBe('before')
    expect(snapSideForChipPoint({ node: labelNode, offset: 2 }, chip)).toBe('before')
    expect(snapSideForChipPoint({ node: labelNode, offset: 3 }, chip)).toBe('after')
    expect(snapSideForChipPoint({ node: labelNode, offset: 5 }, chip)).toBe('after')
  })

  it('removes the whole chip instead of eating an adjacent caret cushion', () => {
    const { chip } = makeChip('alpha')
    const beforeCushion = makeText(CUSHION)
    const afterCushion = makeText(CUSHION)
    const host = makeBlock([beforeCushion, chip, afterCushion, makeText(' ')])

    expect(resolveChipGuard('deleteContentBackward', collapsed(afterCushion, 1), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentBackward', collapsed(afterCushion, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentForward', collapsed(beforeCushion, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteWordBackward', collapsed(afterCushion, 1), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('skips standalone cushion nodes when scanning for an adjacent chip', () => {
    const { chip } = makeChip('alpha')
    const lead = makeText('foo ')
    const tail = makeText(' bar')
    const host = makeBlock([lead, makeText(CUSHION), chip, makeText(CUSHION), tail])

    expect(adjacentChip({ node: lead, offset: 4 }, 'after', host)).toBe(chip)
    expect(adjacentChip({ node: tail, offset: 0 }, 'before', host)).toBe(chip)
    expect(resolveChipGuard('deleteContentForward', collapsed(lead, 4), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentBackward', collapsed(tail, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('leaves the cushion itself natively deletable when real text sits beside it', () => {
    const { chip } = makeChip('alpha')
    const lead = makeText(`foo ${CUSHION}`)
    const tail = makeText(`${CUSHION} bar`)
    const host = makeBlock([lead, chip, tail])

    expect(resolveChipGuard('deleteContentForward', collapsed(lead, 4), host)).toEqual({
      type: 'allow',
    })
    expect(resolveChipGuard('deleteContentBackward', collapsed(tail, 1), host)).toEqual({
      type: 'allow',
    })
    expect(resolveChipGuard('deleteContentForward', collapsed(lead, 5), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
    expect(resolveChipGuard('deleteContentBackward', collapsed(tail, 0), host)).toEqual({
      type: 'remove-chip',
      chip,
    })
  })

  it('allows typing inside a cushion so WebKit edits natively', () => {
    const { chip } = makeChip('alpha')
    const beforeCushion = makeText(CUSHION)
    const afterCushion = makeText(CUSHION)
    const host = makeBlock([beforeCushion, chip, afterCushion])

    expect(resolveChipGuard('insertText', collapsed(beforeCushion, 0), host)).toEqual({
      type: 'allow',
    })
    expect(resolveChipGuard('insertCompositionText', collapsed(beforeCushion, 0), host)).toEqual({
      type: 'allow',
    })
    expect(resolveChipGuard('insertText', collapsed(afterCushion, 1), host)).toEqual({
      type: 'allow',
    })
  })
})

describe('cushion helpers', () => {
  it('strips cushions from serialized text and detects cushion-only nodes', () => {
    expect(stripCushions(`${CUSHION}z${CUSHION} `)).toBe('z ')
    expect(stripCushions(`${CUSHION}${CUSHION}`)).toBe('')
    expect(isCushionText(CUSHION)).toBe(true)
    expect(isCushionText(`${CUSHION}${CUSHION}`)).toBe(true)
    expect(isCushionText('')).toBe(false)
    expect(isCushionText(`${CUSHION}z`)).toBe(false)
    expect(isCushionText(' ')).toBe(false)
  })

  it('keeps @ trigger offsets aligned when cushions precede the query', () => {
    const raw = `${CUSHION}@brav`
    const stripped = stripCushions(raw)
    expect(stripped).toBe('@brav')
    expect(rawOffsetFor(raw, 0)).toBe(1)
    expect(rawOffsetFor(`a${CUSHION}b@x`, 3)).toBe(4)
    expect(rawOffsetFor(raw, stripped.length)).toBe(raw.length)
  })

  it('picks WebKit-safe caret offsets on each side of a chip', () => {
    expect(safeCushionCaretOffset(CUSHION, 'before')).toBe(0)
    expect(safeCushionCaretOffset(CUSHION, 'after')).toBe(1)
    expect(safeCushionCaretOffset(`hi ${CUSHION}`, 'before')).toBe(3)
    expect(safeCushionCaretOffset(`${CUSHION} y`, 'after')).toBe(1)
    expect(safeCushionCaretOffset('abc', 'before')).toBe(0)
    expect(safeCushionCaretOffset('abc', 'after')).toBe(0)
  })
})
