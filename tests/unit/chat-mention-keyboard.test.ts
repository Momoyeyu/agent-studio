import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import {
  findComposerMentionTrigger,
  resolveMentionKeyAction,
} from '../../src/renderer/src/components/chat/composer-mention.ts'
import {
  handleComposerPaste,
  insertReferenceToken,
} from '../../src/renderer/src/components/chat/composer-ref-chips.ts'
import type { MentionItem } from '../../src/renderer/src/components/chat/mention-items.ts'
import { findMentionTrigger } from '../../src/renderer/src/components/chat/mention-search.ts'
import {
  formatReferenceToken,
  type ReferenceTarget,
} from '../../src/renderer/src/reference-tokens.ts'
import { createHeadlessComposer } from './helpers/cm-headless-editor.ts'

const NODE_REF: ReferenceTarget = { kind: 'node', nodeId: 'n-peer', fallbackName: 'peer' }

const itemOf = (name: string): MentionItem => ({
  kind: 'file',
  target: { kind: 'file', path: `src/${name}.ts` },
  path: `src/${name}.ts`,
  indices: [],
})

const stateFor = (doc: string, caret: number) =>
  EditorState.create({ doc, selection: { anchor: caret } })
const viewFrom = (state: EditorState) => ({ state }) as unknown as EditorView

describe('mention trigger detection (caret, chips, and selection rules)', () => {
  it('finds an @query only at a collapsed caret and never inside reference chips', () => {
    expect(findComposerMentionTrigger(viewFrom(stateFor('ask @rou later', 8)), [])).toEqual({
      start: 4,
      end: 8,
      query: 'rou',
    })
    expect(findMentionTrigger('email a@b.com', 13)).toBeNull()
    const rangeState = EditorState.create({ doc: '@rou', selection: { anchor: 1, head: 3 } })
    expect(findComposerMentionTrigger(viewFrom(rangeState), [])).toBeNull()

    const token = formatReferenceToken(NODE_REF)
    const chipDoc = `@pre ${token} @post`
    const refs = [{ from: 5, to: 5 + token.length, target: NODE_REF }]
    expect(findComposerMentionTrigger(viewFrom(stateFor(chipDoc, 5 + 8)), refs)).toBeNull()
    const afterChipEnd = chipDoc.length
    expect(findComposerMentionTrigger(viewFrom(stateFor(chipDoc, afterChipEnd)), refs)).toEqual({
      start: chipDoc.indexOf(' @post') + 1,
      end: afterChipEnd,
      query: 'post',
    })
  })
})

describe('mention popup keyboard routing', () => {
  const items = [itemOf('a'), itemOf('b'), itemOf('c')]

  it('dismisses on Escape, wraps arrows, selects on Enter/Tab, and leaves Shift+Tab to focus navigation', () => {
    expect(resolveMentionKeyAction('Escape', false, items, 0)).toEqual({ kind: 'dismiss' })
    expect(resolveMentionKeyAction('ArrowDown', false, items, 2)).toEqual({
      kind: 'move',
      index: 0,
    })
    expect(resolveMentionKeyAction('ArrowUp', false, items, 0)).toEqual({ kind: 'move', index: 2 })
    expect(resolveMentionKeyAction('Enter', false, items, 1)).toEqual({
      kind: 'select',
      item: items[1],
    })
    expect(resolveMentionKeyAction('Tab', false, items, 2)).toEqual({
      kind: 'select',
      item: items[2],
    })
    expect(resolveMentionKeyAction('Tab', true, items, 1)).toBeNull()
    expect(resolveMentionKeyAction('Enter', false, [], 0)).toBeNull()
  })

  it('prefers mention selection (including Cmd+Enter) over send, yields to IME, and inserts chips with one undo unit', () => {
    const picked = vi.fn(() => true)
    const h = createHeadlessComposer({
      doc: '@pe',
      canSendNow: true,
      hasMentionTrigger: () => true,
      selectMentionOnEnter: picked,
    })
    h.setCaret(3)
    h.pressEnter({ metaKey: true })
    expect(picked).toHaveBeenCalledOnce()
    expect(h.onSendNow).not.toHaveBeenCalled()
    expect(h.onSend).not.toHaveBeenCalled()
    h.startComposition()
    h.pressEnter({ isComposing: true, keyCode: 229 })
    expect(picked).toHaveBeenCalledOnce()

    const editor = createHeadlessComposer({ doc: 'see @pe' })
    editor.setCaret(7)
    const range = findComposerMentionTrigger(editor.view, [])
    if (!range) throw new Error('expected mention trigger')
    insertReferenceToken(editor.view, NODE_REF, { from: range.start, to: range.end })
    expect(editor.text()).toBe(`see ${formatReferenceToken(NODE_REF)} `)
    editor.undo()
    expect(editor.text()).toBe('see @pe')
  })
})

describe('composer paste handler (CM6)', () => {
  const fakePasteEvent = (entries: Record<string, string>, image = false) => {
    const preventDefault = vi.fn()
    const items = image
      ? [{ type: 'image/png', kind: 'file' }]
      : [{ type: 'text/plain', kind: 'string' }]
    return {
      event: {
        clipboardData: { items, getData: (type: string) => entries[type] ?? '' },
        preventDefault,
      } as unknown as ClipboardEvent,
      preventDefault,
    }
  }

  it('routes image paste to capture without inserting text and pastes external HTML as plain text only', () => {
    const onPasteImage = vi.fn()
    const imgEditor = createHeadlessComposer()
    const { event, preventDefault } = fakePasteEvent({}, true)
    expect(
      handleComposerPaste(event, imgEditor.view, {
        canEdit: true,
        canPasteImage: true,
        onPasteImage,
      })
    ).toBe(true)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(onPasteImage).toHaveBeenCalledOnce()
    expect(imgEditor.text()).toBe('')

    const htmlEditor = createHeadlessComposer({ doc: 'keep ' })
    htmlEditor.setCaret(5)
    const paste = fakePasteEvent({
      'text/plain': '+ added\r\n- removed',
      'text/html': '<ul><li><b>added</b></li></ul><script>window.__x=1</script>',
    })
    handleComposerPaste(paste.event, htmlEditor.view, {
      canEdit: true,
      canPasteImage: true,
      onPasteImage,
    })
    expect(htmlEditor.text()).toBe('keep + added\n- removed')
    htmlEditor.undo()
    expect(htmlEditor.text()).toBe('keep ')
  })
})
