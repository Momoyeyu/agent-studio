import { REF_DATA_ATTR } from '../../reference-tokens.ts'
import { CUSHION } from './composer-chip-guard.ts'
import {
  type ComposerInlineTone,
  splitComposerLines,
  tokenizeComposerInline,
} from './composer-markdown.ts'
import { VOICE_PARTIAL_ATTR } from './voice-provisional-span.ts'

export type ComposerHighlightName =
  | 'as-md-marker'
  | 'as-md-accent'
  | 'as-md-ink'
  | 'as-md-muted'
  | 'as-md-code'
  | 'as-md-strong'
  | 'as-md-emphasis'
  | 'as-md-strikethrough'
  | 'as-md-link'

export const COMPOSER_HIGHLIGHT_NAMES: readonly ComposerHighlightName[] = [
  'as-md-marker',
  'as-md-accent',
  'as-md-ink',
  'as-md-muted',
  'as-md-code',
  'as-md-strong',
  'as-md-emphasis',
  'as-md-strikethrough',
  'as-md-link',
]

const TONE_TO_HIGHLIGHT: Record<Exclude<ComposerInlineTone, 'plain'>, ComposerHighlightName> = {
  marker: 'as-md-marker',
  accent: 'as-md-accent',
  code: 'as-md-code',
  strong: 'as-md-strong',
  emphasis: 'as-md-emphasis',
  strikethrough: 'as-md-strikethrough',
  link: 'as-md-link',
}

interface TextPiece {
  node: Text
  offset: number
  start: number
  end: number
}

interface HighlightSpan {
  name: ComposerHighlightName
  start: number
  end: number
}

export const supportsCustomHighlights = (): boolean =>
  typeof CSS !== 'undefined' &&
  'highlights' in CSS &&
  Boolean(CSS.highlights) &&
  typeof Highlight !== 'undefined'

/** Reference chips and provisional voice spans are not draft Markdown; keep highlights off them. */
const isInsideNonDraftIsland = (node: Node, host: HTMLElement): boolean => {
  let current: Node | null = node.parentNode
  while (current && current !== host) {
    if (
      current.nodeType === Node.ELEMENT_NODE &&
      ((current as HTMLElement).hasAttribute(REF_DATA_ATTR) ||
        (current as HTMLElement).hasAttribute(VOICE_PARTIAL_ATTR))
    )
      return true
    current = current.parentNode
  }
  return false
}

/** Groups the host's live text nodes into logical lines, skipping chips and voice partials. */
export const collectTextLines = (host: HTMLElement): { text: string; pieces: TextPiece[] }[] => {
  const lines: { text: string; pieces: TextPiece[] }[] = [{ text: '', pieces: [] }]
  const walker = host.ownerDocument.createTreeWalker(host, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    const node = current as Text
    current = walker.nextNode()
    if (isInsideNonDraftIsland(node, host)) continue
    const parts = node.data.split('\n')
    let offset = 0
    parts.forEach((part, index) => {
      if (index > 0) {
        lines.push({ text: '', pieces: [] })
        offset += 1
      }
      const target = lines[lines.length - 1]
      // Cushions are invisible caret scaffolding: exclude them from line text while keeping each
      // piece's raw DOM offset so Markdown ranges never shift or highlight a cushion.
      let cursor = offset
      for (const run of part.split(CUSHION)) {
        if (run && target) {
          target.pieces.push({
            node,
            offset: cursor,
            start: target.text.length,
            end: target.text.length + run.length,
          })
          target.text += run
        }
        cursor += run.length + 1
      }
      offset += part.length
    })
  }
  return lines
}

const lineSpans = (
  kind: string,
  inCode: boolean,
  marker: string,
  body: string
): HighlightSpan[] => {
  if (inCode) return body.length > 0 ? [{ name: 'as-md-code', start: 0, end: body.length }] : []
  const spans: HighlightSpan[] = []
  if (marker) {
    spans.push({
      name: kind === 'heading' ? 'as-md-marker' : 'as-md-accent',
      start: 0,
      end: marker.length,
    })
  }
  if (kind === 'heading' && body) {
    spans.push({ name: 'as-md-ink', start: marker.length, end: marker.length + body.length })
  }
  if (kind === 'blockquote' && body) {
    spans.push({ name: 'as-md-muted', start: marker.length, end: marker.length + body.length })
  }
  let offset = marker.length
  for (const segment of tokenizeComposerInline(body)) {
    const end = offset + segment.text.length
    if (segment.tone !== 'plain' && end > offset) {
      spans.push({ name: TONE_TO_HIGHLIGHT[segment.tone], start: offset, end })
    }
    offset = end
  }
  return spans
}

/** Pure range computation: maps Markdown spans onto live text nodes without mutating the DOM. */
export const collectHighlightRanges = (host: HTMLElement): Map<ComposerHighlightName, Range[]> => {
  const lines = collectTextLines(host)
  const classified = splitComposerLines(lines.map((line) => line.text).join('\n'))
  const ranges = new Map<ComposerHighlightName, Range[]>()
  const doc = host.ownerDocument
  lines.forEach((line, index) => {
    const meta = classified[index]
    if (!meta || line.pieces.length === 0) return
    for (const span of lineSpans(meta.kind, meta.inCode, meta.marker, meta.body)) {
      for (const piece of line.pieces) {
        const from = Math.max(span.start, piece.start)
        const to = Math.min(span.end, piece.end)
        if (from >= to) continue
        const range = doc.createRange()
        range.setStart(piece.node, piece.offset + (from - piece.start))
        range.setEnd(piece.node, piece.offset + (to - piece.start))
        const list = ranges.get(span.name)
        if (list) list.push(range)
        else ranges.set(span.name, [range])
      }
    }
  })
  return ranges
}

// TS 5.9's lib.dom types `HighlightRegistry` with only `forEach`; the runtime registry is a
// Map-like object supporting `set` and `delete`.
const highlightRegistry = (): Map<string, Highlight> | null =>
  supportsCustomHighlights() ? (CSS.highlights as unknown as Map<string, Highlight>) : null

export const clearComposerHighlights = (): void => {
  const registry = highlightRegistry()
  if (!registry) return
  for (const name of COMPOSER_HIGHLIGHT_NAMES) registry.delete(name)
}

/**
 * Paints Markdown tones via the CSS Custom Highlight API. Unlike the old `<textarea>` overlay this
 * never inserts wrapper elements, so IME composition, caret position and native undo stay intact.
 * No-ops on engines without `CSS.highlights` (macOS < 14.2).
 */
export const applyComposerHighlights = (host: HTMLElement | null): boolean => {
  const registry = highlightRegistry()
  if (!registry) return false
  if (!host) {
    clearComposerHighlights()
    return true
  }
  const ranges = collectHighlightRanges(host)
  for (const name of COMPOSER_HIGHLIGHT_NAMES) {
    const list = ranges.get(name)
    if (list && list.length > 0) registry.set(name, new Highlight(...list))
    else registry.delete(name)
  }
  return true
}
