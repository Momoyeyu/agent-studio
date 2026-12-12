import type { Terminal as HeadlessTerminal } from '@xterm/headless'

const capUtf8Tail = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(-mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  let start = text.length - lo
  if (start > 0) {
    const code = text.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
  }
  return `…\n${text.slice(start)}`
}

export const extractHeadlessViewportText = (headless: HeadlessTerminal): string => {
  const buf = headless.buffer.active
  const lines: string[] = []
  for (let row = 0; row < headless.rows; row += 1) {
    const line = buf.getLine(buf.baseY + row)
    lines.push(line ? line.translateToString(true) : '')
  }
  return lines.join('\n')
}

export const extractHeadlessLines = (headless: HeadlessTerminal, maxLines: number): string => {
  const buf = headless.buffer.active
  let endRow = -1
  for (let row = headless.rows - 1; row >= 0; row -= 1) {
    const line = buf.getLine(buf.baseY + row)
    if (line && line.translateToString(true).trim().length > 0) {
      endRow = buf.baseY + row
      break
    }
  }
  if (endRow < 0) return ''
  const limit = Math.max(1, Math.min(maxLines, 500))
  const minRow = buf.type === 'alternate' ? buf.baseY : 0
  const startRow = Math.max(minRow, endRow - limit + 1)
  const lines: string[] = []
  for (let y = startRow; y <= endRow; y += 1) {
    const line = buf.getLine(y)
    lines.push(line ? line.translateToString(true) : '')
  }
  while (lines.length > 0 && (lines[0] ?? '').trim().length === 0) lines.shift()
  return capUtf8Tail(lines.join('\n'), 8192)
}
