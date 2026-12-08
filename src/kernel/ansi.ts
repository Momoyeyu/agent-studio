const ESC = '\u001b'
const BEL = '\u0007'

const ANSI_PATTERN = new RegExp(
  [
    `${ESC}\\[[0-?]*[ -/]*[@-~]`,
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
    `${ESC}[PX^_][^${ESC}]*${ESC}\\\\`,
    `${ESC}[=>NOc78]`,
  ].join('|'),
  'g'
)

// Terminal interrogation sequences that cause xterm.js to emit automatic replies via onData.
const TERMINAL_QUERY_PATTERN = new RegExp(
  [
    `${ESC}\\[\\??[56]n`, // DSR status / cursor position query
    `${ESC}\\[[>=]?0?c`, // DA1 / DA2 / DA3 device attributes
    `${ESC}\\[\\??\\d+\\$p`, // DECRQM mode query
    `${ESC}\\[>0?q`, // XTVERSION
    `${ESC}\\[\\?u`, // Kitty keyboard protocol query
    `${ESC}\\[(?:14|16|18)t`, // XTWINOPS size queries
    `${ESC}\\](?:10|11|12|4;\\d+);\\?(?:${BEL}|${ESC}\\\\)`, // OSC color queries
  ].join('|'),
  'g'
)

// Matches an orphaned CSI/OSC fragment at the beginning of a sliced stream (never plain text).
const ORPHAN_ESCAPE_PREFIX_RE = new RegExp(
  `^(?:\\[[0-9;?<>=:]*[ -/]*[@-~]|[0-9;?<>=:]+[ -/]*[@-~]|\\]\\d+;[^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`
)

export const stripTerminalQueries = (input: string): string =>
  input.replace(TERMINAL_QUERY_PATTERN, '')

const trimLeadingPartialSequence = (text: string, maxNewlineScan = 8192): string => {
  let out = text
  // Drop an unpaired leading UTF-16 low surrogate if sliced mid-surrogate-pair.
  if (out.length > 0) {
    const firstCode = out.charCodeAt(0)
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      out = out.slice(1)
    }
  }
  const nl = out.indexOf('\n')
  if (nl !== -1 && nl < maxNewlineScan) {
    return out.slice(nl + 1)
  }
  if (!out.startsWith(ESC)) {
    const nextEsc = out.indexOf(ESC)
    if (nextEsc > 0 && nextEsc <= 512 && ORPHAN_ESCAPE_PREFIX_RE.test(out.slice(0, nextEsc))) {
      return out.slice(nextEsc)
    }
    const orphan = out.match(ORPHAN_ESCAPE_PREFIX_RE)
    if (orphan && orphan[0].length > 0 && orphan[0].length <= 64) {
      return out.slice(orphan[0].length)
    }
  }
  return out
}

export const sliceSafeUtf8Tail = (buf: Buffer, truncated: boolean): string => {
  if (!truncated) return buf.toString('utf8')
  let offset = 0
  // Skip UTF-8 continuation bytes (10xxxxxx) at the start of an arbitrary byte slice.
  while (offset < buf.length && ((buf[offset] ?? 0) & 0xc0) === 0x80) {
    offset += 1
  }
  return trimLeadingPartialSequence(buf.subarray(offset).toString('utf8'))
}

export const trimRingBuffer = (buffer: string, keepChars: number): string => {
  if (buffer.length <= keepChars) return buffer
  return trimLeadingPartialSequence(buffer.slice(-keepChars), 4096)
}

export const stripAnsi = (input: string): string =>
  input
    .replace(ANSI_PATTERN, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal bracketed-paste markers
    .replace(/\u001b\[200~|\u001b\[201~/g, '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips non-printable C0/DEL control chars while keeping \b
    .replace(/[\u0000-\u0007\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g, '')

export const renderCarriageReturns = (input: string): string[] => {
  const lines: string[] = []
  for (const rawLineWithCr of stripAnsi(input).replaceAll('\r\n', '\n').split('\n')) {
    const rawLine = rawLineWithCr.replace(/\r$/, '')
    if (!rawLine.includes('\r')) {
      lines.push(rawLine.trimEnd())
      continue
    }
    let buffer = ''
    let cursor = 0
    for (const ch of rawLine) {
      if (ch === '\r') {
        buffer = ''
        cursor = 0
      } else if (ch === '\b') {
        cursor = Math.max(0, cursor - 1)
        buffer = buffer.slice(0, cursor)
      } else {
        if (cursor < buffer.length) {
          buffer = buffer.slice(0, cursor) + ch + buffer.slice(cursor + 1)
        } else {
          buffer = buffer.padEnd(cursor, ' ') + ch
        }
        cursor += ch.length
      }
    }
    lines.push(buffer.trimEnd())
  }
  return lines
}

export const summarizeTerminalTail = (
  raw: string,
  options: { lines?: number; maxBytes?: number } = {}
): string => {
  const maxLines = Math.max(1, Math.min(options.lines ?? 60, 500))
  const maxBytes = Math.max(256, Math.min(options.maxBytes ?? 4096, 65536))
  const slice = raw.slice(-131072)
  const rendered = renderCarriageReturns(slice)
  while (rendered.length > 0 && rendered[rendered.length - 1] === '') rendered.pop()
  while (rendered.length > 0 && rendered[0] === '') rendered.shift()
  const tail = rendered.slice(-maxLines).join('\n')
  const bytes = Buffer.byteLength(tail, 'utf8')
  if (bytes <= maxBytes) return tail
  let lo = 0
  let hi = tail.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(tail.slice(-mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return `…\n${tail.slice(-lo)}`
}
