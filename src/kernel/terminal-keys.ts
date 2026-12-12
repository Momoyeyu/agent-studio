const ESC = '\u001b'
const DEL = '\u007f'

const NAMED_KEYS: Record<string, string> = {
  enter: '\r',
  return: '\r',
  esc: ESC,
  escape: ESC,
  tab: '\t',
  'shift+tab': `${ESC}[Z`,
  backtab: `${ESC}[Z`,
  btab: `${ESC}[Z`,
  space: ' ',
  spacebar: ' ',
  backspace: DEL,
  bs: DEL,
  insert: `${ESC}[2~`,
  ins: `${ESC}[2~`,
  delete: `${ESC}[3~`,
  del: `${ESC}[3~`,
  pageup: `${ESC}[5~`,
  pgup: `${ESC}[5~`,
  pagedown: `${ESC}[6~`,
  pgdn: `${ESC}[6~`,
  f1: `${ESC}OP`,
  f2: `${ESC}OQ`,
  f3: `${ESC}OR`,
  f4: `${ESC}OS`,
  f5: `${ESC}[15~`,
  f6: `${ESC}[17~`,
  f7: `${ESC}[18~`,
  f8: `${ESC}[19~`,
  f9: `${ESC}[20~`,
  f10: `${ESC}[21~`,
  f11: `${ESC}[23~`,
  f12: `${ESC}[24~`,
}

const CURSOR_KEYS: Record<string, string> = {
  up: 'A',
  arrowup: 'A',
  down: 'B',
  arrowdown: 'B',
  right: 'C',
  arrowright: 'C',
  left: 'D',
  arrowleft: 'D',
  home: 'H',
  end: 'F',
}

const KITTY_MOD_BITS: Record<string, number> = {
  shift: 1,
  alt: 2,
  opt: 2,
  option: 2,
  meta: 2,
  ctrl: 4,
  control: 4,
  cmd: 8,
  super: 8,
  win: 8,
}

const TILDE_KEYS: Record<string, number> = {
  insert: 2,
  ins: 2,
  delete: 3,
  del: 3,
  pageup: 5,
  pgup: 5,
  pagedown: 6,
  pgdn: 6,
  f5: 15,
  f6: 17,
  f7: 18,
  f8: 19,
  f9: 20,
  f10: 21,
  f11: 23,
  f12: 24,
}

const SS3_FUNCTION_KEYS: Record<string, string> = {
  f1: 'P',
  f2: 'Q',
  f3: 'R',
  f4: 'S',
}

const KITTY_KEY_CODES: Record<string, number> = {
  enter: 13,
  return: 13,
  esc: 27,
  escape: 27,
  tab: 9,
  space: 32,
  spacebar: 32,
  backspace: 127,
  bs: 127,
}

// US-ASCII base keys for shifted punctuation so Kitty flag 4 (alternate keys) can report
// `base:shifted` pairs such as `\x1b[45:95;6u` (Ctrl+Shift+-) and `\x1b[61:43;6u` (Ctrl+Shift+=).
const SHIFTED_ASCII_TO_BASE: Record<string, string> = {
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
}

const BASE_ASCII_TO_SHIFTED: Record<string, string> = Object.fromEntries(
  Object.entries(SHIFTED_ASCII_TO_BASE).map(([shifted, base]) => [base, shifted])
)

const splitKeyModifiers = (normalized: string): { mods: string[]; base: string } => {
  // Preserve a literal `+` base key (`ctrl++` / `ctrl+shift++`).
  if (normalized.endsWith('++')) {
    const head = normalized.slice(0, -2)
    return { mods: head ? head.split('+') : [], base: '+' }
  }
  const idx = normalized.lastIndexOf('+')
  if (idx <= 0) return { mods: [], base: normalized }
  return { mods: normalized.slice(0, idx).split('+'), base: normalized.slice(idx + 1) }
}

const kittyBaseCode = (base: string, shifted: boolean, reportAlternate: boolean): string | null => {
  if (base.length !== 1) return null
  const code = base.charCodeAt(0)
  if (code < 0x20 || code > 0x7e) return null
  const unshifted = /^[a-zA-Z]$/.test(base)
    ? base.toLowerCase()
    : (SHIFTED_ASCII_TO_BASE[base] ?? base)
  const baseCode = unshifted.charCodeAt(0)
  if (!shifted || !reportAlternate) return `${baseCode}`
  const shiftedCode = /^[a-z]$/.test(unshifted)
    ? unshifted.toUpperCase().charCodeAt(0)
    : (BASE_ASCII_TO_SHIFTED[unshifted] ?? unshifted).charCodeAt(0)
  return baseCode === shiftedCode ? `${baseCode}` : `${baseCode}:${shiftedCode}`
}

const encodeKittyKey = (normalized: string, kittyFlags: number): string | null => {
  const reportAll = (kittyFlags & 8) !== 0
  if (normalized === 'enter' || normalized === 'return') return reportAll ? `${ESC}[13u` : '\r'
  if (normalized === 'esc' || normalized === 'escape') return `${ESC}[27u`
  if (normalized === 'tab') return reportAll ? `${ESC}[9u` : '\t'
  if (normalized === 'shift+tab' || normalized === 'backtab' || normalized === 'btab') {
    return `${ESC}[9;2u`
  }
  if (normalized === 'backspace' || normalized === 'bs') {
    return reportAll ? `${ESC}[127u` : DEL
  }

  const { mods: modNames, base } = splitKeyModifiers(normalized)
  if (modNames.length === 0) return null
  let mask = 0
  for (const mod of modNames) {
    const bit = Object.hasOwn(KITTY_MOD_BITS, mod) ? KITTY_MOD_BITS[mod] : undefined
    if (!bit) return null
    mask |= bit
  }
  if (mask === 0) return null
  const mods = mask + 1

  const cursorFinal = CURSOR_KEYS[base]
  if (cursorFinal) return `${ESC}[1;${mods}${cursorFinal}`
  const ss3Final = Object.hasOwn(SS3_FUNCTION_KEYS, base) ? SS3_FUNCTION_KEYS[base] : undefined
  if (ss3Final) return `${ESC}[1;${mods}${ss3Final}`
  const tildeNumber = Object.hasOwn(TILDE_KEYS, base) ? TILDE_KEYS[base] : undefined
  if (tildeNumber !== undefined) return `${ESC}[${tildeNumber};${mods}~`

  const namedCode = Object.hasOwn(KITTY_KEY_CODES, base) ? KITTY_KEY_CODES[base] : undefined
  if (namedCode !== undefined) return `${ESC}[${namedCode};${mods}u`
  const keyField = kittyBaseCode(base, (mask & 1) !== 0, (kittyFlags & 4) !== 0)
  if (keyField) return `${ESC}[${keyField};${mods}u`
  return null
}

const LEGACY_CTRL_C0: Record<string, string> = {
  '@': '\u0000',
  '`': '\u0000',
  ' ': '\u0000',
  '2': '\u0000',
  '[': '\u001b',
  '3': '\u001b',
  '\\': '\u001c',
  '4': '\u001c',
  ']': '\u001d',
  '5': '\u001d',
  '^': '\u001e',
  '6': '\u001e',
  _: '\u001f',
  '-': '\u001f',
  '/': '\u001f',
  '7': '\u001f',
}

const parseLegacyModifiers = (
  modNames: string[]
): { hasCtrl: boolean; hasAlt: boolean; csiMods: number } | null => {
  let hasCtrl = false
  let hasAlt = false
  let mask = 0
  for (const mod of modNames) {
    if (mod === 'ctrl' || mod === 'control') {
      hasCtrl = true
      mask |= 4
    } else if (mod === 'alt' || mod === 'opt' || mod === 'option' || mod === 'meta') {
      hasAlt = true
      mask |= 2
    } else if (mod === 'shift') {
      mask |= 1
    } else {
      // Super/Cmd/Win has no legacy terminal encoding.
      return null
    }
  }
  return { hasCtrl, hasAlt, csiMods: mask + 1 }
}

const encodeLegacyCtrlOrAlt = (
  base: string,
  mods: { hasCtrl: boolean; hasAlt: boolean; csiMods: number }
): string | null => {
  const { hasCtrl, hasAlt, csiMods } = mods
  const prefix = hasAlt ? ESC : ''
  if (base === 'enter' || base === 'return') {
    if (hasCtrl) return `${ESC}[27;${csiMods};13~`
    return hasAlt ? `${ESC}\r` : null
  }
  if (base === 'backspace' || base === 'bs') {
    if (hasCtrl) return `${prefix}\b`
    return hasAlt ? `${ESC}${DEL}` : null
  }
  if (base === 'tab') return hasAlt ? `${ESC}\t` : null
  if (base === 'esc' || base === 'escape') return hasAlt ? `${ESC}${ESC}` : null
  const ch = base === 'space' || base === 'spacebar' ? ' ' : base
  if (hasCtrl) {
    if (/^[a-z]$/.test(ch)) {
      const c0 = String.fromCharCode(ch.charCodeAt(0) - 96)
      return `${prefix}${c0}`
    }
    const mapped = Object.hasOwn(LEGACY_CTRL_C0, ch) ? LEGACY_CTRL_C0[ch] : undefined
    return mapped !== undefined ? `${prefix}${mapped}` : null
  }
  if (hasAlt && [...ch].length === 1 && (ch.codePointAt(0) ?? 0) >= 0x20) return `${ESC}${ch}`
  return null
}

const encodeLegacyModifiedKey = (
  normalized: string,
  applicationCursorKeys: boolean
): string | null => {
  const { mods: modNames, base } = splitKeyModifiers(normalized)
  if (modNames.length === 0) return null
  const mods = parseLegacyModifiers(modNames)
  if (!mods) return null

  const { hasAlt, csiMods } = mods
  const cursorFinal = CURSOR_KEYS[base]
  if (cursorFinal) {
    if (!hasAlt && csiMods === 2) {
      return applicationCursorKeys ? `${ESC}O${cursorFinal}` : `${ESC}[${cursorFinal}`
    }
    return `${ESC}[1;${csiMods}${cursorFinal}`
  }
  const tildeNumber = Object.hasOwn(TILDE_KEYS, base) ? TILDE_KEYS[base] : undefined
  if (tildeNumber !== undefined) return `${ESC}[${tildeNumber};${csiMods}~`
  const ss3Final = Object.hasOwn(SS3_FUNCTION_KEYS, base) ? SS3_FUNCTION_KEYS[base] : undefined
  if (ss3Final) return `${ESC}[1;${csiMods}${ss3Final}`
  return encodeLegacyCtrlOrAlt(base, mods)
}

export const encodeTerminalKey = (
  key: string,
  applicationCursorKeys: boolean,
  kittyFlags = 0
): string => {
  if ([...key].length === 1) {
    const code = key.codePointAt(0) ?? 0
    if (code >= 0x20) return key
    if (key === '\r' || key === '\n' || key === '\t' || key === ESC) return key
  }
  const normalized = key.trim().toLowerCase().replace(/\s+/g, '')
  if (!normalized) throw new Error('Key cannot be empty')
  if (kittyFlags > 0) {
    const kitty = encodeKittyKey(normalized, kittyFlags)
    if (kitty) return kitty
  }
  const named = Object.hasOwn(NAMED_KEYS, normalized) ? NAMED_KEYS[normalized] : undefined
  if (named) return named
  const cursorFinal = CURSOR_KEYS[normalized]
  if (cursorFinal) {
    return applicationCursorKeys ? `${ESC}O${cursorFinal}` : `${ESC}[${cursorFinal}`
  }
  const legacy = encodeLegacyModifiedKey(normalized, applicationCursorKeys)
  if (legacy) return legacy
  throw new Error(`Unsupported key "${key}"`)
}

export const splitTerminalKeyChord = (key: string): string[] =>
  key.trim().split(/\s+/).filter(Boolean)

export const encodeTerminalKeySteps = (
  keys: readonly string[],
  applicationCursorKeys: boolean,
  kittyFlags = 0
): string[] =>
  keys
    .flatMap((key) => splitTerminalKeyChord(key))
    .map((step) => encodeTerminalKey(step, applicationCursorKeys, kittyFlags))
