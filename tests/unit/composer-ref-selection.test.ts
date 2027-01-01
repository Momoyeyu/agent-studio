import { EditorSelection } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import {
  decodeClipboardPayload,
  encodeClipboardPayload,
} from '../../src/renderer/src/components/chat/composer-doc.ts'
import type { ComposerRefRange } from '../../src/renderer/src/components/chat/composer-markdown-ext.ts'
import {
  normalizePastedText,
  readClipboardWire,
  segmentsToClipboardHtml,
} from '../../src/renderer/src/components/chat/composer-ref-clipboard.ts'
import {
  composerRefTrailingSpace,
  overlappingRef,
  snapComposerSelection,
} from '../../src/renderer/src/components/chat/composer-ref-selection.ts'
import { formatReferenceToken } from '../../src/renderer/src/reference-tokens.ts'

const REF = { kind: 'node', nodeId: 'n-worker1', fallbackName: 'worker-1' } as const
const TOKEN = formatReferenceToken(REF)
const DOC = `ab ${TOKEN} cd`
const REFS: ComposerRefRange[] = [{ from: 3, to: 3 + TOKEN.length, target: REF }]

describe('composer chip selection snapping & expansion', () => {
  it('treats adjacent chip edges as valid caret positions and selects the first overlap', () => {
    const spans: [number, number][] = [
      [0, 3],
      [3, 6],
      [9, 12],
      [14, 19],
    ]
    const refs = spans.map(([from, to]) => ({ from, to, target: REF }))
    for (let from = 0; from <= 20; from += 1) {
      for (let to = from; to <= 20; to += 1) {
        const expected = refs.find((ref) => ref.from < to && ref.to > from)
        expect(overlappingRef(refs, from, to)).toBe(expected)
      }
    }
  })

  it('snaps collapsed carets out of chip interiors to the nearest boundary', () => {
    expect(snapComposerSelection(EditorSelection.single(5), REFS, DOC.length)?.main.head).toBe(3)
    const nearEnd = 3 + TOKEN.length - 2
    expect(
      snapComposerSelection(EditorSelection.single(nearEnd), REFS, DOC.length)?.main.head
    ).toBe(3 + TOKEN.length)
    expect(snapComposerSelection(EditorSelection.single(3), REFS, DOC.length)).toBeNull()
    expect(
      snapComposerSelection(EditorSelection.single(3 + TOKEN.length), REFS, DOC.length)
    ).toBeNull()
  })

  it('expands interior endpoints outward so chips are selected whole (both directions)', () => {
    const fwd = snapComposerSelection(EditorSelection.single(6, 12), REFS, DOC.length)
    expect([fwd?.main.anchor, fwd?.main.head]).toEqual([3, 3 + TOKEN.length])
    const bwd = snapComposerSelection(EditorSelection.single(12, 6), REFS, DOC.length)
    expect([bwd?.main.anchor, bwd?.main.head]).toEqual([3 + TOKEN.length, 3])
    const cross = snapComposerSelection(EditorSelection.single(1, 9), REFS, DOC.length)
    expect([cross?.main.anchor, cross?.main.head]).toEqual([1, 3 + TOKEN.length])
    const outside = snapComposerSelection(EditorSelection.single(0, 2), REFS, DOC.length)
    expect(outside).toBeNull()
  })

  it('clamps endpoints to the current document length and keeps trailing-space parity', () => {
    const over = snapComposerSelection(EditorSelection.single(0, DOC.length + 40), [], DOC.length)
    expect(over?.main.head).toBe(DOC.length)
    expect(composerRefTrailingSpace('', 0)).toBe(' ')
    expect(composerRefTrailingSpace('abc', 3)).toBe(' ')
    expect(composerRefTrailingSpace('abc def', 3)).toBe('')
    expect(composerRefTrailingSpace('abc\ndef', 3)).toBe('')
  })
})

describe('composer reference clipboard codec (plain-text paste semantics)', () => {
  it('round-trips the private MIME payload and normalizes CRLF', () => {
    const segments = [
      { type: 'text' as const, text: 'hi\r\n' },
      { type: 'ref' as const, target: REF },
    ]
    const payload = encodeClipboardPayload(segments)
    expect(decodeClipboardPayload(payload)).toEqual([
      { type: 'text', text: 'hi\r\n' },
      { type: 'ref', target: REF },
    ])
    const mimeOnly = {
      getData: (t: string) => (t === 'application/x-agent-studio-refs' ? payload : ''),
    }
    expect(readClipboardWire(mimeOnly as DataTransfer)).toEqual({
      wire: `hi\n${TOKEN}`,
      source: 'mime',
    })
    expect(normalizePastedText('a\r\nb\rc')).toBe('a\nb\nc')
  })

  it('never derives semantics from external HTML; plain text goes through verbatim', () => {
    const dt = {
      getData: (t: string) =>
        t === 'text/plain'
          ? '+ added\r\n- removed\r\n@@ -1 +1 @@'
          : '<ul><li><b>added</b></li></ul>',
    }
    expect(readClipboardWire(dt as DataTransfer)).toEqual({
      wire: '+ added\n- removed\n@@ -1 +1 @@',
      source: 'text',
    })
    expect(readClipboardWire({ getData: () => '' } as unknown as DataTransfer)).toBeNull()
  })

  it('escapes chip labels and attributes in clipboard HTML', () => {
    const html = segmentsToClipboardHtml(
      [
        { type: 'text', text: '<x>' },
        { type: 'ref', target: REF },
      ],
      () => ({ label: 'a<b>"c"', missing: false })
    )
    expect(html).toContain('&lt;x&gt;')
    expect(html).toContain('data-as-ref="node"')
    expect(html).toContain('a&lt;b&gt;&quot;c&quot;')
  })
})
