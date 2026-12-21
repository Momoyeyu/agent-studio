import { TERMINAL_CSI_SEQ_RE } from '../../../shared/terminal.ts'

const ESC = '\u001b'

interface ParsedKittyKey {
  key: number
  shifted: number
  mods: number
  event: number
  text: string | null
}

// Kitty CSI-u: CSI key[:shifted[:base]] [;modifiers[:event][;text-codepoints]] u.
// With REPORT_ASSOCIATED_TEXT (flag 16) and no modifiers, xterm emits `\x1b[49;;49u`.
const parseKittyKeyToken = (token: string): ParsedKittyKey | null => {
  if (!token.startsWith(`${ESC}[`) || !token.endsWith('u')) return null
  const body = token.slice(2, -1)
  if (!body || !/^[\d;:]*$/.test(body)) return null
  const fields = body.split(';')
  if (fields.length > 3) return null
  const keyParts = fields[0]?.split(':') ?? []
  const key = Number(keyParts[0])
  if (!Number.isSafeInteger(key) || key <= 0) return null
  const shifted = keyParts[1] ? Number(keyParts[1]) : 0
  const modParts = fields[1] !== undefined ? fields[1].split(':') : []
  const mods = modParts[0] ? Number(modParts[0]) : 1
  const event = modParts[1] ? Number(modParts[1]) : 1
  const textField = fields[2] ?? modParts[2]
  let text: string | null = null
  if (textField) {
    const codes = textField.split(':').map((part) => Number(part))
    if (codes.some((code) => !Number.isSafeInteger(code) || code <= 0 || code > 0x10ffff)) {
      return null
    }
    text = String.fromCodePoint(...codes)
  }
  return { key, shifted, mods, event, text }
}

export const matchKittyTokens = (data: string): string[] | null => {
  if (!data.startsWith(ESC)) return null
  const tokens = data.match(TERMINAL_CSI_SEQ_RE)
  return tokens && tokens.join('') === data ? tokens : null
}

export const isPlainKittyBackspace = (tokens: string[]): boolean =>
  tokens.every((token) => {
    const parsed = parseKittyKeyToken(token)
    if (!parsed || parsed.event === 3) return false
    const mods = (parsed.mods - 1) & ~(64 | 128)
    return (parsed.key === 8 || parsed.key === 127) && mods === 0
  })

export const decodeKittyPrintableText = (tokens: string[]): string | null => {
  let text = ''
  for (const token of tokens) {
    const parsed = parseKittyKeyToken(token)
    if (!parsed) return null
    if (parsed.event === 3) continue
    const { key, shifted, text: associated } = parsed
    if (key < 32 || key === 127 || key >= 57344) return null
    const mods = (parsed.mods - 1) & ~(64 | 128)
    if (mods === 0) {
      text += associated ?? String.fromCodePoint(key)
    } else if (mods === 1) {
      const shiftedChar =
        associated ?? (shifted >= 32 && shifted < 57344 ? String.fromCodePoint(shifted) : null)
      if (!shiftedChar) return null
      text += shiftedChar
    } else {
      return null
    }
  }
  return text || null
}
