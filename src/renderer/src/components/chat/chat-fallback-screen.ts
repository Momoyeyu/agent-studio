import type { ChatCapability } from '../../../../shared/chat-types.ts'

const ESC = '\u001b'
const BEL = '\u0007'

const ANSI_OR_CONTROL_RE = new RegExp(
  [
    `${ESC}\\[[0-?]*[ -/]*[@-~]`,
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?`,
    `${ESC}[PX^_][^${ESC}]*${ESC}\\\\`,
    `${ESC}[ -/]*[0-~]`,
    '[\\u0000-\\u0007\\u000b\\u000c\\u000e-\\u001f\\u007f]',
  ].join('|'),
  'g'
)

export const stripAnsiSequences = (text: string): string =>
  text.replace(ANSI_OR_CONTROL_RE, '').replace(/\t/g, '    ')

export const renderFallbackLines = (raw: string): string[] => {
  const normalized = stripAnsiSequences(raw).replace(/\r\n/g, '\n')
  return normalized.split('\n').map((line) => {
    const lastCr = line.lastIndexOf('\r')
    let visible = lastCr < 0 ? line : line.slice(lastCr + 1)
    if (visible.includes('\b')) {
      let out = ''
      for (const ch of visible) {
        out = ch === '\b' ? out.slice(0, -1) : out + ch
      }
      visible = out
    }
    return visible.replace(/ +$/g, '')
  })
}

const sliceTailAtCodePoint = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text
  let start = text.length - maxChars
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff) start += 1
  return text.slice(start)
}

export const formatFallbackScreen = (raw: string, maxChars = 12_000): string => {
  const cleaned = stripAnsiSequences(raw).replace(/\r\n/g, '\n')
  const lines = renderFallbackLines(sliceTailAtCodePoint(cleaned, maxChars))
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

export const usesLiveFallbackScreen = (capability: ChatCapability): boolean =>
  capability === 'terminal_fallback' || capability === 'waiting'

export const shouldShowWaitingFallback = (
  capability: ChatCapability,
  itemCount: number,
  screen: string | null
): boolean => capability === 'waiting' && itemCount === 0 && Boolean(screen?.trim())
