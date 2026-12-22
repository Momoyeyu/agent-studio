import { normalizeScreenLines } from './interaction-prompt.ts'

export const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars|\d+ lines pasted)/i
const COMPOSER_PREFIX_RE = /^\s*[│┃]?\s*[>❯›]\s+/
// Bottom input line, including an empty `›` composer (trailing space trimmed by normalization).
const COMPOSER_LINE_RE = /^\s*[│┃]?\s*[>❯›](?:\s|$)/
const PASTE_SIZE_RE =
  /\[(?:Pasted text #\d+ \+(\d+) lines|Pasted Content ([\d,]+) chars|(\d+) lines pasted)/i

const firstLineOf = (clean: string): string =>
  (clean.split('\n').find((l) => l.trim().length > 0) ?? '').trim().slice(0, 24)

// Legacy verifySubmit heuristic: any paste marker or the first line near the bottom.
export const hasUnsubmittedPasteInInputBox = (screen: string, clean: string): boolean => {
  const bottom = normalizeScreenLines(screen, { preRendered: true }).slice(-8)
  if (PASTE_ACK.test(bottom.join('\n'))) return true
  const snippet = firstLineOf(clean)
  return (
    snippet.length >= 8 &&
    bottom.some((line) => COMPOSER_PREFIX_RE.test(line) && line.includes(snippet))
  )
}

const markerMatchesPaste = (line: string, clean: string): boolean => {
  const m = PASTE_SIZE_RE.exec(line)
  if (!m) return false
  const newlines = clean.split('\n').length - 1
  const lines = m[1] ?? m[3]
  if (lines !== undefined) return Math.abs(Number(lines) - newlines) <= 1
  const chars = Number((m[2] ?? '').replaceAll(',', ''))
  return Math.abs(chars - clean.length) <= Math.max(2, clean.length * 0.01)
}

// Proof that the composer *currently* holds this paste: the bottom-most composer line (never a
// transcript echo above it) shows this paste's first line or a size-matched paste marker.
export const composerHoldsPaste = (screen: string, clean: string): boolean => {
  const bottom = normalizeScreenLines(screen, { preRendered: true }).slice(-8)
  const composer = bottom.findLast((line) => COMPOSER_LINE_RE.test(line))
  if (!composer) return false
  const snippet = firstLineOf(clean)
  return markerMatchesPaste(composer, clean) || (snippet.length >= 8 && composer.includes(snippet))
}
