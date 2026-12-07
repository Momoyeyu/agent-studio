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
