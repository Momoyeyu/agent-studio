import { findBacktickRun, parseInline } from './markdown-inline.ts'
import {
  MARKDOWN_MAX_DEPTH,
  type MarkdownBlock,
  type MarkdownTableAlign,
} from './markdown-types.ts'

const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/
const LIST_ITEM_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/

interface BlockMatch {
  block: MarkdownBlock
  next: number
}

const splitTableRow = (line: string): string[] => {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)

  const cells: string[] = []
  let current = ''
  let i = 0
  while (i < trimmed.length) {
    const ch = trimmed[i] ?? ''
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 2
      continue
    }
    if (ch === '`') {
      let ticks = 0
      while (trimmed[i + ticks] === '`') ticks += 1
      const close = findBacktickRun(trimmed, i + ticks, ticks)
      if (close !== -1) {
        current += trimmed.slice(i, close + ticks).replace(/\\\|/g, '|')
        i = close + ticks
        continue
      }
      current += trimmed.slice(i, i + ticks)
      i += ticks
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      i += 1
      continue
    }
    current += ch
    i += 1
  }
  cells.push(current.trim())
  return cells
}

const parseTableDelimiter = (line: string): MarkdownTableAlign[] | null => {
  const trimmed = line.trim()
  if (!trimmed.includes('-')) return null
  const cells = splitTableRow(trimmed)
  if (cells.length === 0) return null
  const align: MarkdownTableAlign[] = []
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) align.push('center')
    else if (left) align.push('left')
    else if (right) align.push('right')
    else align.push(null)
  }
  return align
}

const isTableStart = (lines: string[], index: number): MarkdownTableAlign[] | null => {
  const headerLine = lines[index]
  const delimiterLine = lines[index + 1]
  if (!headerLine?.includes('|') || !delimiterLine) return null
  const align = parseTableDelimiter(delimiterLine)
  if (!align) return null
  return splitTableRow(headerLine).length === align.length ? align : null
}

const matchFenceOpen = (
  line: string
): { indent: number; char: string; length: number; info: string } | null => {
  const match = FENCE_OPEN_RE.exec(line)
  if (!match) return null
  const [, indentText = '', fenceRun = '', info = ''] = match
  const char = fenceRun[0] ?? ''
  if (char === '`' && info.includes('`')) return null
  return { indent: indentText.length, char, length: fenceRun.length, info }
}

const matchFenceClose = (line: string, fenceChar: string, fenceLen: number): boolean => {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
  const run = match?.[1] ?? ''
  return run[0] === fenceChar && run.length >= fenceLen
}

const listMarkerKind = (marker: string): string => (/^\d/.test(marker) ? 'ol' : marker)

const startsNewBlock = (lines: string[], index: number): boolean => {
  const line = lines[index] ?? ''
  if (matchFenceOpen(line)) return true
  if (HEADING_RE.test(line) || HR_RE.test(line) || BLOCKQUOTE_RE.test(line)) return true
  if (LIST_ITEM_RE.test(line)) return true
  return isTableStart(lines, index) !== null
}

const parseFenceBlock = (
  lines: string[],
  start: number,
  fence: NonNullable<ReturnType<typeof matchFenceOpen>>
): BlockMatch => {
  const language = fence.info.trim().split(/\s+/)[0] ?? ''
  const content: string[] = []
  let i = start + 1
  while (i < lines.length) {
    const contentLine = lines[i] ?? ''
    if (matchFenceClose(contentLine, fence.char, fence.length)) {
      i += 1
      break
    }
    let strip = 0
    while (strip < fence.indent && contentLine[strip] === ' ') strip += 1
    content.push(contentLine.slice(strip))
    i += 1
  }
  return { block: { type: 'code', language, code: content.join('\n') }, next: i }
}

const tryParseFence = (lines: string[], start: number, _depth: number): BlockMatch | null => {
  const fence = matchFenceOpen(lines[start] ?? '')
  return fence ? parseFenceBlock(lines, start, fence) : null
}

const tryParseHeading = (lines: string[], start: number, depth: number): BlockMatch | null => {
  const heading = HEADING_RE.exec(lines[start] ?? '')
  if (!heading) return null
  const level = (heading[1]?.length || 1) as 1 | 2 | 3 | 4 | 5 | 6
  const raw = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim()
  return {
    block: { type: 'heading', level, children: parseInline(raw, depth + 1) },
    next: start + 1,
  }
}

const tryParseHr = (lines: string[], start: number, _depth: number): BlockMatch | null =>
  HR_RE.test(lines[start] ?? '') ? { block: { type: 'hr' }, next: start + 1 } : null

const tryParseBlockquote = (lines: string[], start: number, depth: number): BlockMatch | null => {
  if (!BLOCKQUOTE_RE.test(lines[start] ?? '')) return null
  const quoted: string[] = []
  let i = start
  while (i < lines.length) {
    const match = BLOCKQUOTE_RE.exec(lines[i] ?? '')
    if (!match) break
    quoted.push(match[1] ?? '')
    i += 1
  }
  return { block: { type: 'blockquote', children: parseBlocks(quoted, depth + 1) }, next: i }
}

const parseTableRow = (rowLine: string, columnCount: number, depth: number) => {
  const cells = splitTableRow(rowLine)
  const normalized = []
  for (let c = 0; c < columnCount; c += 1) {
    normalized.push(parseInline(cells[c] ?? '', depth + 1))
  }
  return normalized
}

const tryParseTable = (lines: string[], start: number, depth: number): BlockMatch | null => {
  const align = isTableStart(lines, start)
  if (!align) return null
  const header = parseTableRow(lines[start] ?? '', align.length, depth)
  let i = start + 2
  const rows = []
  while (i < lines.length) {
    const rowLine = lines[i] ?? ''
    if (!rowLine.trim() || !rowLine.includes('|')) break
    rows.push(parseTableRow(rowLine, align.length, depth))
    i += 1
  }
  return { block: { type: 'table', align, header, rows }, next: i }
}

const matchSameListItem = (
  line: string,
  baseIndent: number,
  markerKind: string
): RegExpExecArray | null => {
  const match = LIST_ITEM_RE.exec(line)
  if (!match) return null
  if ((match[1]?.length ?? 0) !== baseIndent) return null
  return listMarkerKind(match[2] ?? '') === markerKind ? match : null
}

const findNextListItem = (
  lines: string[],
  from: number,
  baseIndent: number,
  markerKind: string
): number => {
  let lookahead = from + 1
  while (lookahead < lines.length && !(lines[lookahead] ?? '').trim()) lookahead += 1
  const candidateLine = lines[lookahead]
  return candidateLine && matchSameListItem(candidateLine, baseIndent, markerKind) ? lookahead : -1
}

const isListContinuationAfterBlank = (
  lines: string[],
  from: number,
  contentIndent: number
): boolean => {
  let lookahead = from + 1
  while (lookahead < lines.length && !(lines[lookahead] ?? '').trim()) lookahead += 1
  const afterBlank = lines[lookahead]
  if (!afterBlank) return false
  return (/^ */.exec(afterBlank)?.[0].length ?? 0) >= contentIndent
}

const collectListItemLines = (
  lines: string[],
  start: number,
  contentIndent: number,
  baseIndent: number
): { itemLines: string[]; next: number } => {
  const itemLines: string[] = []
  let i = start
  while (i < lines.length) {
    const nextLine = lines[i] ?? ''
    if (!nextLine.trim()) {
      if (!isListContinuationAfterBlank(lines, i, contentIndent)) break
      itemLines.push('')
      i += 1
      continue
    }
    const nextIndent = /^ */.exec(nextLine)?.[0].length ?? 0
    if (nextIndent >= contentIndent) {
      itemLines.push(nextLine.slice(contentIndent))
      i += 1
      continue
    }
    const nextListMatch = LIST_ITEM_RE.exec(nextLine)
    if (nextListMatch && (nextListMatch[1]?.length ?? 0) >= baseIndent) break
    if (startsNewBlock(lines, i)) break
    itemLines.push(nextLine.trimStart())
    i += 1
  }
  return { itemLines, next: i }
}

const parseListItem = (
  lines: string[],
  start: number,
  itemMatch: RegExpExecArray,
  baseIndent: number,
  depth: number
): { item: MarkdownBlock[]; next: number } => {
  const currentLine = lines[start] ?? ''
  const itemIndent = itemMatch[1]?.length ?? 0
  const itemMarker = itemMatch[2] ?? ''
  const rawRest = currentLine.slice(itemIndent + itemMarker.length)
  const leadingSpaces = /^[ \t]*/.exec(rawRest)?.[0].length ?? 0
  const padding = leadingSpaces >= 1 && leadingSpaces <= 4 ? leadingSpaces : 1
  const contentIndent = itemIndent + itemMarker.length + padding
  const { itemLines, next } = collectListItemLines(lines, start + 1, contentIndent, baseIndent)
  itemLines.unshift(itemMatch[4] ?? '')
  while (itemLines.length > 0 && !(itemLines[itemLines.length - 1] ?? '').trim()) {
    itemLines.pop()
  }
  return { item: parseBlocks(itemLines, depth + 1), next }
}

const tryParseList = (lines: string[], start: number, depth: number): BlockMatch | null => {
  const firstMatch = LIST_ITEM_RE.exec(lines[start] ?? '')
  if (!firstMatch) return null
  const baseIndent = firstMatch[1]?.length ?? 0
  const marker = firstMatch[2] ?? '-'
  const ordered = /\d/.test(marker[0] ?? '')
  const markerKind = ordered ? 'ol' : marker
  const startNumber = ordered ? Number.parseInt(marker, 10) || 1 : 1
  const items: MarkdownBlock[][] = []
  let i = start

  while (i < lines.length) {
    if (!(lines[i] ?? '').trim()) {
      const nextItem = findNextListItem(lines, i, baseIndent, markerKind)
      if (nextItem === -1) break
      i = nextItem
    }
    const itemMatch = matchSameListItem(lines[i] ?? '', baseIndent, markerKind)
    if (!itemMatch) break
    const parsed = parseListItem(lines, i, itemMatch, baseIndent, depth)
    items.push(parsed.item)
    i = parsed.next
  }

  return { block: { type: 'list', ordered, start: startNumber, items }, next: i }
}

const parseParagraphBlock = (lines: string[], start: number, depth: number): BlockMatch => {
  const paragraphLines: string[] = [(lines[start] ?? '').trim()]
  let i = start + 1
  while (i < lines.length) {
    const nextLine = lines[i] ?? ''
    if (!nextLine.trim() || startsNewBlock(lines, i)) break
    paragraphLines.push(nextLine.trim())
    i += 1
  }
  return {
    block: { type: 'paragraph', children: parseInline(paragraphLines.join('\n'), depth + 1) },
    next: i,
  }
}

const BLOCK_PARSERS = [
  tryParseFence,
  tryParseHeading,
  tryParseHr,
  tryParseBlockquote,
  tryParseTable,
  tryParseList,
]

export const parseBlocks = (lines: string[], depth: number): MarkdownBlock[] => {
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (!line.trim()) {
      i += 1
      continue
    }
    if (depth > MARKDOWN_MAX_DEPTH) {
      blocks.push({ type: 'paragraph', children: parseInline(line, depth) })
      i += 1
      continue
    }

    let parsed: BlockMatch | null = null
    for (const parse of BLOCK_PARSERS) {
      parsed = parse(lines, i, depth)
      if (parsed) break
    }
    const result = parsed ?? parseParagraphBlock(lines, i, depth)
    blocks.push(result.block)
    i = result.next
  }

  return blocks
}

export const parseMarkdown = (markdown: string): MarkdownBlock[] => {
  if (!markdown.trim()) return []
  const normalized = markdown.replace(/\r\n?/g, '\n')
  return parseBlocks(normalized.split('\n'), 0)
}
