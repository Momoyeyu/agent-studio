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

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes and non-printable C0/DEL controls while keeping \t \n \r \b
const ANSI_OR_CONTROL_PATTERN = new RegExp(
  `${ANSI_PATTERN.source}|[\\u0000-\\u0007\\u000b\\u000c\\u000e-\\u001a\\u001c-\\u001f\\u007f]`,
  'g'
)

export const stripAnsi = (input: string): string => input.replace(ANSI_OR_CONTROL_PATTERN, '')

export const renderCarriageReturns = (input: string): string[] => {
  const parts = stripAnsi(input).split('\n')
  const lines: string[] = []
  for (let i = 0; i < parts.length; i += 1) {
    let rawLine = parts[i] ?? ''
    if (i + 1 < parts.length && rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1)
    if (rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1)
    const lastCr = rawLine.lastIndexOf('\r')
    if (lastCr < 0) {
      lines.push(rawLine.trimEnd())
      continue
    }
    // Each '\r' clears the line buffer, so only the segment after the last '\r' survives.
    let tail = rawLine.slice(lastCr + 1)
    if (tail.includes('\b')) {
      let out = ''
      for (const ch of tail) {
        out = ch === '\b' ? out.slice(0, -1) : out + ch
      }
      tail = out
    }
    lines.push(tail.trimEnd())
  }
  return lines
}

const utf8Tail = (text: string, maxBytes: number): string => {
  let bytes = 0
  let i = text.length
  while (i > 0) {
    const code = text.charCodeAt(i - 1)
    let size = 1
    if (code >= 0x800) {
      size = 3
      if (code >= 0xdc00 && code <= 0xdfff && i > 1) {
        const hi = text.charCodeAt(i - 2)
        if (hi >= 0xd800 && hi <= 0xdbff) {
          size = 4
          i -= 1
        }
      }
    } else if (code >= 0x80) {
      size = 2
    }
    if (bytes + size > maxBytes) break
    bytes += size
    i -= 1
  }
  return `…\n${text.slice(i)}`
}

export const summarizeTerminalTail = (
  raw: string,
  options: { lines?: number; maxBytes?: number } = {}
): string => {
  const maxLines = Math.max(1, Math.min(options.lines ?? 60, 500))
  const maxBytes = Math.max(256, Math.min(options.maxBytes ?? 4096, 65536))
  const bound = Math.max(0, raw.length - 131072)
  let pos = raw.length
  while (pos > bound) {
    const c = raw.charCodeAt(pos - 1)
    if (c !== 10 && c !== 13 && c !== 32 && c !== 9 && c !== 12 && c !== 11) break
    pos -= 1
  }
  for (let seen = 0; seen < maxLines && pos > bound; seen += 1) {
    const nl = raw.lastIndexOf('\n', pos - 1)
    if (nl < bound) {
      pos = bound
      break
    }
    pos = nl
  }
  let start = pos < raw.length && raw.charCodeAt(pos) === 10 ? pos + 1 : pos
  let rendered = renderCarriageReturns(raw.slice(start))
  while (rendered.length > 0 && rendered[rendered.length - 1] === '') rendered.pop()
  if (start > bound) {
    let lead = 0
    while (lead < rendered.length && rendered[lead] === '') lead += 1
    if (rendered.length - lead < maxLines) {
      start = bound
      rendered = renderCarriageReturns(raw.slice(bound))
      while (rendered.length > 0 && rendered[rendered.length - 1] === '') rendered.pop()
    }
  }
  if (start === bound) {
    while (rendered.length > 0 && rendered[0] === '') rendered.shift()
  }
  const tail = rendered.slice(-maxLines).join('\n')
  return Buffer.byteLength(tail, 'utf8') <= maxBytes ? tail : utf8Tail(tail, maxBytes)
}
