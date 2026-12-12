import { TERMINAL_CSI_SEQ_RE } from '../../../shared/terminal.ts'

const ESC = '\u001b'

const KITTY_REPORT_EVENT_TYPES = 0b00010
const KITTY_REPORT_ALTERNATE_KEYS = 0b00100
const KITTY_REPORT_ALL_KEYS_AS_ESCAPE_CODES = 0b01000
const KITTY_REPORT_ASSOCIATED_TEXT = 0b10000

type KittyKeyEventType = 1 | 2 | 3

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

/**
 * macOS Chinese IMEs (`SCIM`) pre-translate `NSEvent.characters` to full-width punctuation (`。`),
 * so Chromium dispatches `keydown.key === '。'` even when the IME contextually commits half-width
 * `.` via `insertText:` (e.g. after a digit in `0.4.1`). xterm cancels non-229 keydowns after
 * emitting `event.key`, which suppresses `beforeinput` and loses the IME's actual decision.
 * Defer unmodified single non-ASCII keydowns to `beforeinput` so the committed text wins.
 */
export const shouldDeferKeyToBeforeInput = (event: {
  key: string
  keyCode?: number
  isComposing?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}): boolean => {
  if (event.isComposing || event.keyCode === 229) return false
  if (event.ctrlKey || event.altKey || event.metaKey) return false
  if (!event.key) return false
  const code = event.key.codePointAt(0) ?? 0
  if (code <= 0x7f) return false
  return event.key.length === (code > 0xffff ? 2 : 1)
}

export const deferredKeyIdentity = (
  event: Pick<KeyboardEvent, 'code' | 'key' | 'keyCode'>
): string => {
  if (event.code) return `code:${event.code}`
  if (event.keyCode) return `keyCode:${event.keyCode}`
  return `key:${event.key}`
}

const resolveUnshiftedKittyCode = (event: { key: string; code?: string; shiftKey?: boolean }) => {
  if (event.shiftKey && event.code) {
    if (event.code.startsWith('Digit') && event.code.length === 6) {
      const digit = event.code.charAt(5)
      if (digit >= '0' && digit <= '9') return digit.charCodeAt(0)
    } else if (event.code.startsWith('Key') && event.code.length === 4) {
      return event.code.charAt(3).toLowerCase().charCodeAt(0)
    }
  }
  const textCode = event.key.codePointAt(0) ?? 0
  return textCode >= 65 && textCode <= 90 ? textCode + 32 : textCode
}

/**
 * Encodes a deferred printable key using the same Kitty CSI-u rules as xterm's KittyKeyboard
 * (unmodified or Shift-only printable keys), so bypassing xterm's `_keyDown`/`_keyUp` for IME
 * pre-translated punctuation still produces paired CSI-u press/repeat/release events.
 * Returns `null` when Kitty mode would emit raw text (or nothing, e.g. release without flag 2).
 */
export const encodeDeferredKittyKey = (
  event: { key: string; code?: string; shiftKey?: boolean },
  flags: number,
  eventType: KittyKeyEventType
): string | null => {
  if (flags <= 0 || event.key.length !== 1) return null
  const reportEventTypes = (flags & KITTY_REPORT_EVENT_TYPES) !== 0
  if (eventType === 3 && !reportEventTypes) return null
  const useCsiU =
    (flags & KITTY_REPORT_ALL_KEYS_AS_ESCAPE_CODES) !== 0 || (reportEventTypes && eventType === 3)
  if (!useCsiU) return eventType === 3 ? null : event.key

  const keyCode = resolveUnshiftedKittyCode(event)
  const textCode = event.key.codePointAt(0) ?? 0
  let seq = `${ESC}[${keyCode}`
  if ((flags & KITTY_REPORT_ALTERNATE_KEYS) !== 0 && event.shiftKey) {
    seq += `:${textCode}`
  }

  const modifiers = event.shiftKey ? 2 : 0
  const associatedText =
    (flags & KITTY_REPORT_ASSOCIATED_TEXT) !== 0 && eventType !== 3 ? textCode : undefined
  const needsEventType = reportEventTypes && eventType !== 1

  if (modifiers > 0 || needsEventType || associatedText !== undefined) {
    seq += ';'
    if (modifiers > 0) seq += modifiers
    else if (needsEventType) seq += '1'
    if (needsEventType) seq += `:${eventType}`
  }
  if (associatedText !== undefined) {
    seq += `;${associatedText}`
  }
  return `${seq}u`
}
