import { classifyExternalUrl } from '../../shared/ipc.ts'

export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'emphasis'; children: MarkdownInline[] }
  | { type: 'strikethrough'; children: MarkdownInline[] }
  | { type: 'link'; url: string; children: MarkdownInline[] }

export type MarkdownTableAlign = 'left' | 'center' | 'right' | null

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: MarkdownInline[] }
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'code'; language: string; code: string }
  | { type: 'blockquote'; children: MarkdownBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: MarkdownBlock[][] }
  | {
      type: 'table'
      align: MarkdownTableAlign[]
      header: MarkdownInline[][]
      rows: MarkdownInline[][][]
    }
  | { type: 'hr' }

const MAX_DEPTH = 8
const ASCII_PUNCTUATION_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/
const ALPHANUMERIC_RE = /^[A-Za-z0-9]$/
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/
const LIST_ITEM_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/
const AUTOLINK_RE = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i

const pushText = (out: MarkdownInline[], text: string) => {
  if (!text) return
  const last = out[out.length - 1]
  if (last?.type === 'text') last.text += text
  else out.push({ type: 'text', text })
}

const findBacktickRun = (text: string, from: number, length: number): number => {
  let i = from
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1
      continue
    }
    let run = 0
    while (text[i + run] === '`') run += 1
    if (run === length) return i
    i += run
  }
  return -1
}

const findClosingBracket = (text: string, from: number): number => {
  let depth = 0
  let i = from
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      let ticks = 0
      while (text[i + ticks] === '`') ticks += 1
      const close = findBacktickRun(text, i + ticks, ticks)
      if (close !== -1) {
        i = close + ticks
        continue
      }
      i += ticks
      continue
    }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      if (depth === 0) return i
      depth -= 1
    }
    i += 1
  }
  return -1
}

const findClosingParen = (text: string, from: number): number => {
  let depth = 0
  let i = from
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '<') {
      const gt = text.indexOf('>', i + 1)
      if (gt !== -1 && !/\s/.test(text.slice(i + 1, gt))) {
        i = gt + 1
        continue
      }
    }
    if (ch === '(') depth += 1
    else if (ch === ')') {
      if (depth === 0) return i
      depth -= 1
    }
    i += 1
  }
  return -1
}

const extractLinkDestination = (rawInside: string): string | null => {
  const trimmed = rawInside.trim()
  if (!trimmed) return null
  let dest: string
  if (trimmed.startsWith('<')) {
    const gt = trimmed.indexOf('>')
    if (gt === -1) return null
    dest = trimmed.slice(1, gt)
  } else {
    const ws = trimmed.search(/\s/)
    dest = ws === -1 ? trimmed : trimmed.slice(0, ws)
  }
  return dest.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
}

const findClosingDelimiter = (
  text: string,
  from: number,
  marker: string,
  guardIntraWord: boolean
): number => {
  const markerChar = marker[0] ?? ''
  let i = from
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      let ticks = 0
      while (text[i + ticks] === '`') ticks += 1
      const close = findBacktickRun(text, i + ticks, ticks)
      if (close !== -1) {
        i = close + ticks
        continue
      }
      i += ticks
      continue
    }
    if (ch !== undefined && ch === markerChar) {
      let run = 0
      while (text[i + run] === markerChar) run += 1
      const prev = text[i - 1] ?? ''
      const next = text[i + run] ?? ''
      const intraWord = guardIntraWord && ALPHANUMERIC_RE.test(prev) && ALPHANUMERIC_RE.test(next)
      if (!intraWord && run === marker.length && i > from) return i
      i += run
      continue
    }
    i += 1
  }
  return -1
}

export const parseInline = (text: string, depth = 0): MarkdownInline[] => {
  const out: MarkdownInline[] = []
  if (!text) return out
  if (depth > MAX_DEPTH) {
    pushText(out, text)
    return out
  }

  let plain = ''
  let i = 0
  const flush = () => {
    if (plain) {
      pushText(out, plain)
      plain = ''
    }
  }

  while (i < text.length) {
    const ch = text[i] ?? ''
    const nextChar = text[i + 1] ?? ''

    if (ch === '\\' && nextChar && ASCII_PUNCTUATION_RE.test(nextChar)) {
      plain += nextChar
      i += 2
      continue
    }

    if (ch === '`') {
      let ticks = 0
      while (text[i + ticks] === '`') ticks += 1
      const close = findBacktickRun(text, i + ticks, ticks)
      if (close !== -1) {
        let code = text.slice(i + ticks, close).replace(/\n/g, ' ')
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) {
          code = code.slice(1, -1)
        }
        flush()
        out.push({ type: 'code', text: code })
        i = close + ticks
        continue
      }
      plain += text.slice(i, i + ticks)
      i += ticks
      continue
    }

    if (ch === '<') {
      const match = AUTOLINK_RE.exec(text.slice(i))
      const rawUrl = match?.[1]
      if (match && rawUrl) {
        const target = classifyExternalUrl(rawUrl)
        if (target) {
          flush()
          out.push({ type: 'link', url: target.url, children: [{ type: 'text', text: rawUrl }] })
          i += match[0].length
          continue
        }
      }
      plain += '<'
      i += 1
      continue
    }

    const isImage = ch === '!' && nextChar === '['
    if (ch === '[' || isImage) {
      const bracketStart = isImage ? i + 1 : i
      const closeBracket = findClosingBracket(text, bracketStart + 1)
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = findClosingParen(text, closeBracket + 2)
        if (closeParen !== -1) {
          const rawDest = extractLinkDestination(text.slice(closeBracket + 2, closeParen))
          const target = rawDest ? classifyExternalUrl(rawDest) : null
          if (!isImage && target) {
            flush()
            const label = text.slice(bracketStart + 1, closeBracket)
            out.push({
              type: 'link',
              url: target.url,
              children: parseInline(label, depth + 1),
            })
          } else {
            plain += text.slice(i, closeParen + 1)
          }
          i = closeParen + 1
          continue
        }
      }
      plain += ch
      i += 1
      continue
    }

    if (ch === '*' || ch === '_' || (ch === '~' && nextChar === '~')) {
      let markerLen = 1
      if (ch === '~') markerLen = 2
      else if (nextChar === ch) markerLen = text[i + 2] === ch ? 3 : 2
      const marker = ch.repeat(markerLen)
      const prev = text[i - 1] ?? ''
      const next = text[i + markerLen] ?? ''
      const guardIntraWord = ch === '_'
      const opensIntraWord =
        guardIntraWord && ALPHANUMERIC_RE.test(prev) && ALPHANUMERIC_RE.test(next)
      if (!opensIntraWord && next && !/\s/.test(next)) {
        const close = findClosingDelimiter(text, i + markerLen, marker, guardIntraWord)
        if (close !== -1 && !/\s/.test(text[close - 1] ?? '')) {
          flush()
          const children = parseInline(text.slice(i + markerLen, close), depth + 1)
          if (marker === '~~') out.push({ type: 'strikethrough', children })
          else if (markerLen === 3) {
            out.push({ type: 'strong', children: [{ type: 'emphasis', children }] })
          } else if (markerLen === 2) out.push({ type: 'strong', children })
          else out.push({ type: 'emphasis', children })
          i = close + markerLen
          continue
        }
      }
      plain += marker
      i += markerLen
      continue
    }

    plain += ch
    i += 1
  }

  flush()
  return out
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

const parseBlocks = (lines: string[], depth: number): MarkdownBlock[] => {
  const blocks: MarkdownBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (!line.trim()) {
      i += 1
      continue
    }

    if (depth > MAX_DEPTH) {
      blocks.push({ type: 'paragraph', children: parseInline(line, depth) })
      i += 1
      continue
    }

    const fence = matchFenceOpen(line)
    if (fence) {
      const language = fence.info.trim().split(/\s+/)[0] ?? ''
      const content: string[] = []
      i += 1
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
      blocks.push({ type: 'code', language, code: content.join('\n') })
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      const level = (heading[1]?.length || 1) as 1 | 2 | 3 | 4 | 5 | 6
      const raw = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim()
      blocks.push({ type: 'heading', level, children: parseInline(raw, depth + 1) })
      i += 1
      continue
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoted: string[] = []
      while (i < lines.length) {
        const match = BLOCKQUOTE_RE.exec(lines[i] ?? '')
        if (!match) break
        quoted.push(match[1] ?? '')
        i += 1
      }
      blocks.push({ type: 'blockquote', children: parseBlocks(quoted, depth + 1) })
      continue
    }

    const tableAlign = isTableStart(lines, i)
    if (tableAlign) {
      const normalizeRow = (rowLine: string): MarkdownInline[][] => {
        const cells = splitTableRow(rowLine)
        const normalized: MarkdownInline[][] = []
        for (let c = 0; c < tableAlign.length; c += 1) {
          normalized.push(parseInline(cells[c] ?? '', depth + 1))
        }
        return normalized
      }
      const header = normalizeRow(line)
      i += 2
      const rows: MarkdownInline[][][] = []
      while (i < lines.length) {
        const rowLine = lines[i] ?? ''
        if (!rowLine.trim() || !rowLine.includes('|')) break
        rows.push(normalizeRow(rowLine))
        i += 1
      }
      blocks.push({ type: 'table', align: tableAlign, header, rows })
      continue
    }

    const listMatch = LIST_ITEM_RE.exec(line)
    if (listMatch) {
      const baseIndent = listMatch[1]?.length ?? 0
      const marker = listMatch[2] ?? '-'
      const ordered = /\d/.test(marker[0] ?? '')
      const markerKind = ordered ? 'ol' : marker
      const start = ordered ? Number.parseInt(marker, 10) || 1 : 1
      const items: MarkdownBlock[][] = []

      while (i < lines.length) {
        if (!(lines[i] ?? '').trim()) {
          let lookahead = i + 1
          while (lookahead < lines.length && !(lines[lookahead] ?? '').trim()) lookahead += 1
          const candidateLine = lines[lookahead]
          const candidate = candidateLine ? LIST_ITEM_RE.exec(candidateLine) : null
          if (
            !candidate ||
            (candidate[1]?.length ?? 0) !== baseIndent ||
            listMarkerKind(candidate[2] ?? '') !== markerKind
          ) {
            break
          }
          i = lookahead
        }
        const currentLine = lines[i] ?? ''
        const itemMatch = LIST_ITEM_RE.exec(currentLine)
        if (!itemMatch) break
        const itemIndentText = itemMatch[1] ?? ''
        const itemMarker = itemMatch[2] ?? ''
        const itemIndent = itemIndentText.length
        const itemKind = listMarkerKind(itemMarker)
        if (itemIndent !== baseIndent || itemKind !== markerKind) break

        const rawRest = currentLine.slice(itemIndent + itemMarker.length)
        const leadingSpaces = /^[ \t]*/.exec(rawRest)?.[0].length ?? 0
        const contentIndent =
          itemIndent +
          itemMarker.length +
          (leadingSpaces >= 1 && leadingSpaces <= 4 ? leadingSpaces : 1)
        const itemLines: string[] = [itemMatch[4] ?? '']
        i += 1

        while (i < lines.length) {
          const nextLine = lines[i] ?? ''
          if (!nextLine.trim()) {
            let lookahead = i + 1
            while (lookahead < lines.length && !(lines[lookahead] ?? '').trim()) lookahead += 1
            const afterBlank = lines[lookahead]
            if (!afterBlank) break
            const nextIndent = /^ */.exec(afterBlank)?.[0].length ?? 0
            if (nextIndent >= contentIndent) {
              itemLines.push('')
              i += 1
              continue
            }
            break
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

        while (itemLines.length > 0 && !(itemLines[itemLines.length - 1] ?? '').trim()) {
          itemLines.pop()
        }
        items.push(parseBlocks(itemLines, depth + 1))
      }

      blocks.push({ type: 'list', ordered, start, items })
      continue
    }

    const paragraphLines: string[] = [line.trim()]
    i += 1
    while (i < lines.length) {
      const nextLine = lines[i] ?? ''
      if (!nextLine.trim() || startsNewBlock(lines, i)) break
      paragraphLines.push(nextLine.trim())
      i += 1
    }
    blocks.push({
      type: 'paragraph',
      children: parseInline(paragraphLines.join('\n'), depth + 1),
    })
  }

  return blocks
}

export const parseMarkdown = (markdown: string): MarkdownBlock[] => {
  if (!markdown.trim()) return []
  const normalized = markdown.replace(/\r\n?/g, '\n')
  return parseBlocks(normalized.split('\n'), 0)
}
