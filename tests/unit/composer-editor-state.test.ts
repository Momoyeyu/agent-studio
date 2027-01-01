import { EditorSelection, EditorState, RangeSet } from '@codemirror/state'
import { afterEach, expect, it, vi } from 'vitest'
import {
  composerRefreshEffects,
  createComposerDecorationField,
} from '../../src/renderer/src/components/chat/composer-editor-state.ts'
import { composerMarkdownParser } from '../../src/renderer/src/components/chat/composer-markdown-ext.ts'

const token = '@[node:n-beta "Beta"]'

const setup = (doc: string, initialViewMode: 'source' | 'rendered' = 'rendered') => {
  const resolve = vi.fn(() => ({ label: 'Beta', missing: false }))
  const { extensions, field } = createComposerDecorationField({
    initialViewMode,
    getChipProvider: () => ({ resolve, getIconSvg: () => null }),
  })
  return { state: EditorState.create({ doc, extensions }), field, resolve, extensions }
}

afterEach(() => {
  vi.restoreAllMocks()
})

it('reuses markup across cursor moves and refreshes chip labels on demand', () => {
  const parse = vi.spyOn(composerMarkdownParser, 'parse')
  const { state, field, resolve } = setup(`plain **bold** ${token}`)
  const plain = state.update({ selection: { anchor: 4 } }).state
  expect(plain.field(field).decorationSet).toBe(state.field(field).decorationSet)
  const inside = plain.update({ selection: { anchor: 9 } }).state
  expect(inside.field(field).decorationSet).not.toBe(plain.field(field).decorationSet)
  const outside = inside.update({ selection: { anchor: 15 } }).state
  expect(outside.field(field).decorationSet).not.toBe(inside.field(field).decorationSet)
  expect(resolve).toHaveBeenCalledOnce()
  expect(parse).toHaveBeenCalledOnce()
  const refreshed = outside.update({ effects: composerRefreshEffects.refresh() }).state
  expect(resolve).toHaveBeenCalledTimes(2)
  const changed = refreshed.update({ changes: { from: 0, insert: '文' } }).state
  expect(changed.field(field).refs[0]?.from).toBe(16)
  expect(parse).toHaveBeenCalledTimes(2)
})

it('keeps chips atomic in source mode without parsing Markdown until preview', () => {
  const parse = vi.spyOn(composerMarkdownParser, 'parse')
  const { state, field } = setup(`**title** ${token}`, 'source')
  const moved = state.update({ selection: { anchor: 12 } }).state
  expect(moved.selection.main.head).toBe(10)
  expect(moved.field(field).refs).toHaveLength(1)
  expect(parse).not.toHaveBeenCalled()
  const preview = moved.update({ effects: composerRefreshEffects.viewMode('rendered') }).state
  expect(preview.field(field).decorationSet.size).toBeGreaterThan(1)
  expect(parse).toHaveBeenCalledOnce()
})

it('keeps preedit text outside both edges of a reference during composition', () => {
  const { state, field } = setup(token)
  const composing = state.update({ effects: composerRefreshEffects.composing(true) }).state
  const before = composing.update({ changes: { from: 0, insert: '中文' } }).state
  const after = before.update({ changes: { from: before.doc.length, insert: '输入' } }).state
  const committed = after.update({ effects: composerRefreshEffects.composing(false) }).state
  for (const current of [before, after, committed]) {
    expect(current.field(field).refs).toMatchObject([{ from: 2, to: token.length + 2 }])
  }
  expect(committed.doc.toString()).toBe(`中文${token}输入`)
})

it('matches fresh rendering across nested marks, lists, code fences and selection changes', () => {
  const doc = '# Title\n> **bold *inner*** with [site](url)\n- [x] item\n~~~js\ntrue\n~~~\noutside'
  const { state, field, extensions } = setup(doc)
  let current = state
  const positions = Array.from({ length: doc.length + 1 }, (_, i) => i)
  for (const head of [...positions, ...positions.reverse()]) {
    const selection = EditorSelection.single(head, head % 12 ? head : doc.length)
    const fresh = EditorState.create({ doc, selection, extensions })
    current = current.update({ selection }).state
    expect(
      RangeSet.eq([current.field(field).decorationSet], [fresh.field(field).decorationSet]),
      `cursor at ${head}`
    ).toBe(true)
  }
})
