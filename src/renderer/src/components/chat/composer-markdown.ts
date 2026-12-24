import {
  matchReferenceToken,
  type ReferenceKind,
  type ReferenceToken,
} from '../../reference-tokens.ts'

export type ComposerLineKind = 'heading' | 'blockquote' | 'list' | 'code' | 'text'

export interface ComposerPreviewLine {
  kind: ComposerLineKind
  inCode: boolean
  isFence: boolean
  marker: string
  body: string
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/
const HEADING_LINE_RE = /^(\s{0,3}#{1,6}[ \t]+)(.*)$/
const BLOCKQUOTE_LINE_RE = /^(\s{0,3}>[ \t]?)(.*)$/
const LIST_LINE_RE = /^(\s*(?:[-*+]|\d{1,3}[.)])[ \t]+)(.*)$/

const matchFenceClose = (line: string, fence: string): boolean => {
  const match = FENCE_OPEN_RE.exec(line)
  if (!match) return false
  const run = match[1] ?? ''
  const rest = (match[2] ?? '').trim()
  return run[0] === fence[0] && run.length >= fence.length && rest === ''
}

const classifyLine = (line: string): Pick<ComposerPreviewLine, 'kind' | 'marker' | 'body'> => {
  const rules: Array<[ComposerLineKind, RegExp]> = [
    ['heading', HEADING_LINE_RE],
    ['blockquote', BLOCKQUOTE_LINE_RE],
    ['list', LIST_LINE_RE],
  ]
  for (const [kind, re] of rules) {
    const match = re.exec(line)
    if (match) return { kind, marker: match[1] ?? '', body: match[2] ?? '' }
  }
  return { kind: 'text', marker: '', body: line }
}

// One output entry per textarea line keeps vertical rhythm and wrap points 1:1 with the native
// textarea so the visible caret and selection never drift away from the highlighted text.
export const splitComposerLines = (draft: string): ComposerPreviewLine[] => {
  const lines = draft.split('\n')
  const result: ComposerPreviewLine[] = []
  let openFence: string | null = null
  for (const line of lines) {
    if (openFence) {
      const isFence = matchFenceClose(line, openFence)
      if (isFence) openFence = null
      result.push({ kind: 'code', inCode: true, isFence, marker: '', body: line })
      continue
    }
    const fenceMatch = FENCE_OPEN_RE.exec(line)
    if (fenceMatch) {
      openFence = fenceMatch[1] ?? '```'
      result.push({ kind: 'code', inCode: true, isFence: true, marker: '', body: line })
      continue
    }
    result.push({ ...classifyLine(line), inCode: false, isFence: false })
  }
  return result
}

export type ComposerInlineTone =
  | 'plain'
  | 'marker'
  | 'accent'
  | 'ref-prefix'
  | 'ref-label'
  | 'ref-suffix'
  | 'code'
  | 'strong'
  | 'emphasis'
  | 'strikethrough'
  | 'link'

export interface ComposerInlineSegment {
  text: string
  tone: ComposerInlineTone
  composing?: boolean
  /** Set on the prefix segment of a reference token so the overlay can paint its type icon. */
  refKind?: ReferenceKind
  /** Set on every segment of a reference token (`prefix + label + suffix === ref.raw`). */
  ref?: ReferenceToken
}

export interface ComposerTextRange {
  start: number
  end: number
}

interface InlineToken {
  segments: ComposerInlineSegment[]
  next: number
}

const EMPHASIS_OPEN_RE = /^(\*{1,3}|_{1,3}|~~)(?=\S)/

const delimitedTone = (delim: string): ComposerInlineTone => {
  if (delim === '~~') return 'strikethrough'
  return delim.length >= 2 ? 'strong' : 'emphasis'
}

const findClosingRun = (text: string, from: number, ch: string, length: number): number => {
  let i = from
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] !== ch) {
      i += 1
      continue
    }
    let run = 0
    while (text[i + run] === ch) run += 1
    if (run === length) return i
    i += run
  }
  return -1
}

const wrapDelimited = (
  text: string,
  i: number,
  delim: string,
  innerTone: ComposerInlineTone,
  close: number
): InlineToken => ({
  segments: [
    { text: delim, tone: 'marker' },
    { text: text.slice(i + delim.length, close), tone: innerTone },
    { text: delim, tone: 'marker' },
  ],
  next: close + delim.length,
})

// Splits a reference into hidden prefix / visible label / hidden suffix segments. Concatenating
// their text reproduces `ref.raw` exactly, so the transparent glyphs keep their native advance
// width and the overlay never drifts from the textarea caret.
const referenceSegments = (ref: ReferenceToken): ComposerInlineSegment[] => {
  const segments: ComposerInlineSegment[] = [
    { text: ref.prefix, tone: 'ref-prefix', refKind: ref.kind, ref },
    { text: ref.label, tone: 'ref-label', ref },
  ]
  if (ref.suffix) segments.push({ text: ref.suffix, tone: 'ref-suffix', ref })
  return segments
}

const tryBracketToken = (text: string, i: number): InlineToken | null => {
  const ch = text[i]
  if (ch === '[' && text[i - 1] === '!') return null
  const ref = matchReferenceToken(text, i)
  if (ref) return { segments: referenceSegments(ref), next: i + ref.raw.length }
  if (ch !== '[') return null
  const closeBracket = text.indexOf('](', i + 1)
  if (closeBracket <= i + 1) return null
  const closeParen = text.indexOf(')', closeBracket + 2)
  if (closeParen <= closeBracket + 2) return null
  return {
    segments: [
      { text: '[', tone: 'marker' },
      { text: text.slice(i + 1, closeBracket), tone: 'link' },
      { text: text.slice(closeBracket, closeParen + 1), tone: 'marker' },
    ],
    next: closeParen + 1,
  }
}

const tryInlineToken = (text: string, i: number): InlineToken | null => {
  const ch = text[i]
  if (ch === '@' || ch === '[') return tryBracketToken(text, i)
  if (ch === '`') {
    let ticks = 0
    while (text[i + ticks] === '`') ticks += 1
    const close = findClosingRun(text, i + ticks, '`', ticks)
    if (close === -1) return null
    return wrapDelimited(text, i, '`'.repeat(ticks), 'code', close)
  }
  if (ch !== '*' && ch !== '_' && ch !== '~') return null
  const match = EMPHASIS_OPEN_RE.exec(text.slice(i))
  const delim = match?.[1]
  if (!delim) return null
  if (ch === '_' && /[A-Za-z0-9]/.test(text[i - 1] ?? '')) return null
  let searchFrom = i + delim.length
  while (searchFrom < text.length) {
    const close = findClosingRun(text, searchFrom, ch, delim.length)
    if (close === -1) return null
    if (!/\s/.test(text[close - 1] ?? '')) {
      return wrapDelimited(text, i, delim, delimitedTone(delim), close)
    }
    searchFrom = close + delim.length
  }
  return null
}

// Lossless inline segmentation: concatenating segment.text always reproduces the exact source
// string so preview glyph widths and wrap points never diverge from the textarea.
export const tokenizeComposerInline = (text: string): ComposerInlineSegment[] => {
  const segments: ComposerInlineSegment[] = []
  let plainStart = 0
  let i = 0
  while (i < text.length) {
    const token = tryInlineToken(text, i)
    if (!token) {
      i += 1
      continue
    }
    if (i > plainStart) segments.push({ text: text.slice(plainStart, i), tone: 'plain' })
    segments.push(...token.segments)
    i = token.next
    plainStart = i
  }
  if (plainStart < text.length) {
    segments.push({ text: text.slice(plainStart), tone: 'plain' })
  }
  return segments
}

// Splits segments along the active IME preedit range so the preview can underline only the
// composing text while the transparent textarea keeps native IME focus and caret behavior.
export const annotateComposingSegments = (
  segments: ComposerInlineSegment[],
  startOffset: number,
  range: ComposerTextRange | null
): ComposerInlineSegment[] => {
  if (!range || range.end <= range.start) return segments
  const out: ComposerInlineSegment[] = []
  let offset = startOffset
  for (const segment of segments) {
    const segStart = offset
    const segEnd = offset + segment.text.length
    offset = segEnd
    const from = Math.max(segStart, range.start)
    const to = Math.min(segEnd, range.end)
    if (from >= to) {
      out.push(segment)
      continue
    }
    const leading = from > segStart
    if (leading) out.push({ ...segment, text: segment.text.slice(0, from - segStart) })
    out.push({
      ...segment,
      text: segment.text.slice(from - segStart, to - segStart),
      composing: true,
      refKind: leading ? undefined : segment.refKind,
    })
    if (to < segEnd) {
      out.push({ ...segment, text: segment.text.slice(to - segStart), refKind: undefined })
    }
  }
  return out
}

/**
 * Returns the full span of a complete reference token ending exactly at `caret` (outside code
 * fences and code spans), so Backspace can remove the chip atomically. Returns null otherwise.
 */
export const findAtomicBackspaceRange = (
  draft: string,
  caret: number
): ComposerTextRange | null => {
  if (caret <= 0 || caret > draft.length) return null
  const lineStart = draft.lastIndexOf('\n', caret - 1) + 1
  const lineEndIndex = draft.indexOf('\n', caret)
  const lineEnd = lineEndIndex === -1 ? draft.length : lineEndIndex
  const line = splitComposerLines(draft.slice(0, lineEnd)).at(-1)
  if (!line || line.inCode) return null
  const bodyColumn = caret - lineStart - line.marker.length
  if (bodyColumn <= 0) return null
  let offset = 0
  for (const segment of tokenizeComposerInline(line.body)) {
    const end = offset + segment.text.length
    const isTokenEnd = segment.ref && !segment.ref.suffix
    if (end === bodyColumn && (segment.tone === 'ref-suffix' || isTokenEnd)) {
      const tokenLength = segment.ref?.raw.length ?? 0
      const start = lineStart + line.marker.length + end - tokenLength
      return tokenLength > 0 ? { start, end: caret } : null
    }
    offset = end
  }
  return null
}
