import { classifyExternalUrl } from '../../shared/ipc.ts'
import { MARKDOWN_MAX_DEPTH, type MarkdownInline } from './markdown-types.ts'

const IMAGE_REF_RE = /^@?\[图片\s*(\d+)\]/

const ASCII_PUNCTUATION_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/
const ALPHANUMERIC_RE = /^[A-Za-z0-9]$/
const AUTOLINK_RE = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i

interface InlineMatch {
  node: MarkdownInline | null
  plain: string
  next: number
}

const plainMatch = (plain: string, next: number): InlineMatch => ({ node: null, plain, next })

export const pushText = (out: MarkdownInline[], text: string) => {
  if (!text) return
  const last = out[out.length - 1]
  if (last?.type === 'text') last.text += text
  else out.push({ type: 'text', text })
}

export const findBacktickRun = (text: string, from: number, length: number): number => {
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

const skipCodeSpan = (text: string, from: number): number => {
  let ticks = 0
  while (text[from + ticks] === '`') ticks += 1
  const close = findBacktickRun(text, from + ticks, ticks)
  return close !== -1 ? close + ticks : from + ticks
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
      i = skipCodeSpan(text, i)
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
      i = skipCodeSpan(text, i)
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

const tryParseEscape = (text: string, i: number, _depth: number): InlineMatch | null => {
  const nextChar = text[i + 1] ?? ''
  if (text[i] !== '\\' || !nextChar || !ASCII_PUNCTUATION_RE.test(nextChar)) return null
  return plainMatch(nextChar, i + 2)
}

const tryParseCodeSpan = (text: string, i: number, _depth: number): InlineMatch | null => {
  if (text[i] !== '`') return null
  let ticks = 0
  while (text[i + ticks] === '`') ticks += 1
  const close = findBacktickRun(text, i + ticks, ticks)
  if (close === -1) return plainMatch(text.slice(i, i + ticks), i + ticks)
  let code = text.slice(i + ticks, close).replace(/\n/g, ' ')
  if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) {
    code = code.slice(1, -1)
  }
  return { node: { type: 'code', text: code }, plain: '', next: close + ticks }
}

const tryParseAutolink = (text: string, i: number, _depth: number): InlineMatch | null => {
  if (text[i] !== '<') return null
  const match = AUTOLINK_RE.exec(text.slice(i))
  const rawUrl = match?.[1]
  const target = rawUrl ? classifyExternalUrl(rawUrl) : null
  if (match && rawUrl && target) {
    return {
      node: { type: 'link', url: target.url, children: [{ type: 'text', text: rawUrl }] },
      plain: '',
      next: i + match[0].length,
    }
  }
  return plainMatch('<', i + 1)
}

const tryParseLink = (text: string, i: number, depth: number): InlineMatch | null => {
  const ch = text[i] ?? ''
  const isImage = ch === '!' && text[i + 1] === '['
  if (ch !== '[' && !isImage) return null
  const bracketStart = isImage ? i + 1 : i
  const closeBracket = findClosingBracket(text, bracketStart + 1)
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return plainMatch(ch, i + 1)
  const closeParen = findClosingParen(text, closeBracket + 2)
  if (closeParen === -1) return plainMatch(ch, i + 1)

  const rawDest = extractLinkDestination(text.slice(closeBracket + 2, closeParen))
  const target = rawDest ? classifyExternalUrl(rawDest) : null
  if (!isImage && target) {
    const label = text.slice(bracketStart + 1, closeBracket)
    return {
      node: { type: 'link', url: target.url, children: parseInline(label, depth + 1) },
      plain: '',
      next: closeParen + 1,
    }
  }
  return plainMatch(text.slice(i, closeParen + 1), closeParen + 1)
}

const wrapEmphasis = (marker: string, children: MarkdownInline[]): MarkdownInline => {
  if (marker === '~~') return { type: 'strikethrough', children }
  if (marker.length === 3) return { type: 'strong', children: [{ type: 'emphasis', children }] }
  if (marker.length === 2) return { type: 'strong', children }
  return { type: 'emphasis', children }
}

const tryParseEmphasis = (text: string, i: number, depth: number): InlineMatch | null => {
  const ch = text[i] ?? ''
  const nextChar = text[i + 1] ?? ''
  if (ch !== '*' && ch !== '_' && !(ch === '~' && nextChar === '~')) return null

  let markerLen = 1
  if (ch === '~') markerLen = 2
  else if (nextChar === ch) markerLen = text[i + 2] === ch ? 3 : 2
  const marker = ch.repeat(markerLen)
  const prev = text[i - 1] ?? ''
  const next = text[i + markerLen] ?? ''
  const guardIntraWord = ch === '_'
  const opensIntraWord = guardIntraWord && ALPHANUMERIC_RE.test(prev) && ALPHANUMERIC_RE.test(next)

  if (!opensIntraWord && next && !/\s/.test(next)) {
    const close = findClosingDelimiter(text, i + markerLen, marker, guardIntraWord)
    if (close !== -1 && !/\s/.test(text[close - 1] ?? '')) {
      const children = parseInline(text.slice(i + markerLen, close), depth + 1)
      return { node: wrapEmphasis(marker, children), plain: '', next: close + markerLen }
    }
  }
  return plainMatch(marker, i + markerLen)
}

const tryParseImageRef = (text: string, i: number, _depth: number): InlineMatch | null => {
  const ch = text[i]
  const startsToken =
    ch === '@' ? text[i + 1] === '[' : ch === '[' && text[i - 1] !== '@' && text[i - 1] !== '!'
  if (!startsToken) return null
  const match = IMAGE_REF_RE.exec(text.slice(i))
  const index = Number(match?.[1] ?? 0)
  if (!match || !Number.isInteger(index) || index < 1) return null
  const next = i + match[0].length
  if (ch === '[' && text[next] === '(') return null
  return {
    node: { type: 'image_ref', index, label: `图片 ${index}` },
    plain: '',
    next,
  }
}

const INLINE_PARSERS = [
  tryParseEscape,
  tryParseCodeSpan,
  tryParseAutolink,
  tryParseImageRef,
  tryParseLink,
  tryParseEmphasis,
]

export const parseInline = (text: string, depth = 0): MarkdownInline[] => {
  const out: MarkdownInline[] = []
  if (!text) return out
  if (depth > MARKDOWN_MAX_DEPTH) {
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
    let parsed: InlineMatch | null = null
    for (const parse of INLINE_PARSERS) {
      parsed = parse(text, i, depth)
      if (parsed) break
    }
    if (!parsed) {
      plain += text[i] ?? ''
      i += 1
      continue
    }
    if (parsed.node) {
      flush()
      out.push(parsed.node)
    } else {
      plain += parsed.plain
    }
    i = parsed.next
  }

  flush()
  return out
}
