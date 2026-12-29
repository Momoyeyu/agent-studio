// Safe escape sequence that clears leaked interactive TUI modes (synchronized output,
// alternate screen, mouse tracking, focus reporting, bracketed paste, cursor keys/origin,
// hidden cursor, scroll margins, Kitty keyboard protocol, modifyOtherKeys, Win32 input mode,
// and SGR attributes) without erasing scrollback.
export const TERMINAL_MODE_RESET =
  '\u001b[?2026l\u001b[?1049l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1016l\u001b[?1004l\u001b[?2004l\u001b[?1l\u001b[?6l\u001b[?7h\u001b[?25h\u001b[r\u001b[<u\u001b[=0;1u\u001b[>4m\u001b[?9001l\u001b[0m'

// Full clean-screen reset emitted whenever a fresh PTY session starts on a node (e.g. CLI switch
// or restart), aligning the live renderer viewport with the brand-new headless terminal at (1, 1).
export const TERMINAL_SESSION_RESET = `${TERMINAL_MODE_RESET}\u001b[2J\u001b[3J\u001b[H`

const ESC = '\u001b'
const BEL = '\u0007'
const CR = '\r'
const LF = '\n'
const BS = '\u0008'
const DEL = '\u007f'
const ST_PATTERN = `${ESC}\\\\`

// Full ECMA-48 CSI sequence, including ':' sub-parameters (Kitty CSI u alternate keys / event
// types such as `\x1b[98:66;6u` and `\x1b[13;1:3u`) that `[0-9;?]*` patterns fail to match.
export const TERMINAL_CSI_SEQ_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'gu')

const OSC_SEQ_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ST_PATTERN})`, 'gu')
const STRING_SEQ_RE = new RegExp(`${ESC}[PX^_][^${ESC}${BEL}]*(?:${ST_PATTERN}|${BEL})`, 'gu')
const SS3_SEQ_RE = new RegExp(`${ESC}O[ -/]*[0-~]`, 'gu')
const ESC_SEQ_RE = new RegExp(`${ESC}[\\s\\S]`, 'gu')
const C1_CSI_SEQ_RE = /\u009b[0-?]*[ -/]*[@-~]/gu
const PLAIN_ENTER_RE = new RegExp(`^(?:${CR})+$`, 'u')
const MODIFIED_NEWLINE_LEGACY_RE = new RegExp(`^(?:${LF}|${ESC}${CR}|${ESC}${LF})+$`, 'u')
const BACKSPACE_LEGACY_RE = new RegExp(`^[${BS}${DEL}]+$`, 'u')

const PROTOCOL_REPLY_TOKEN = [
  `${ESC}\\[[IO]`, // Focus in/out
  `${ESC}\\[\\d+;\\d+(?:;\\d+)?R`, // Cursor position report (CPR)
  `${ESC}\\[[?>=][\\d;]*c`, // Primary / secondary / tertiary device attributes (DA1/DA2/DA3)
  `${ESC}\\[\\??\\d+;\\d+\\$y`, // DECRPM / mode report
  `${ESC}\\[\\?\\d*u`, // Kitty keyboard protocol query reply
  `${ESC}P>\\|[^${ESC}${BEL}]*(?:${ST_PATTERN}|${BEL})`, // XTVERSION
  `${ESC}P\\d\\$r[^${ESC}]*${ST_PATTERN}`, // DECRQSS reply
  `${ESC}\\]\\d+;[^${BEL}${ESC}]*(?:${BEL}|${ST_PATTERN})`, // OSC color / palette / clipboard replies
  `${ESC}\\[(?:4|8|9|10|11|14|15|16|18|19|20|21);[\\d;]*t`, // XTWINOPS reports
  `${ESC}_G[^${ESC}${BEL}]*(?:${ST_PATTERN}|${BEL})`, // Kitty graphics APC reply
  `${ESC}\\[<\\d+;\\d+;\\d+[Mm]`, // SGR mouse
  `${ESC}\\[M[\\s\\S]{3}`, // X10 mouse
].join('|')
const PROTOCOL_REPLY_RE = new RegExp(`^(?:${PROTOCOL_REPLY_TOKEN})+$`, 'u')

export const isTerminalProtocolReply = (data: string): boolean =>
  data.length > 0 && PROTOCOL_REPLY_RE.test(data)

// Identity / keyboard / cursor-position queries answered authoritatively by the kernel's
// per-PTY headless terminal (even for background or mid-hydration nodes). Renderer xterm
// instances must NOT forward duplicate replies for these; OSC color/palette queries stay
// with the renderer so CLIs see the live UI theme.
const KERNEL_REPLY_TOKEN = [
  `${ESC}\\[[?>=][\\d;]*c`, // DA1 / DA2 / DA3
  `${ESC}\\[\\?\\d+u`, // Kitty keyboard flags query reply
  `${ESC}P>\\|[^${ESC}${BEL}]*(?:${ST_PATTERN}|${BEL})`, // XTVERSION
  `${ESC}\\[\\d+;\\d+R`, // CPR (legacy modified-F3 excluded below)
  `${ESC}\\[\\?\\d+;\\d+(?:;\\d+)?R`, // DECXCPR (row;col[;page])
].join('|')
const KERNEL_REPLY_RE = new RegExp(`^(?:${KERNEL_REPLY_TOKEN})+$`, 'u')
const CPR_ONLY_RE = new RegExp(`^(?:${ESC}\\[\\d+;\\d+R)+$`, 'u')
const LEGACY_MODIFIED_F3_RE = new RegExp(`^(?:${ESC}\\[1;(?:[2-9]|1[0-6])R)+$`, 'u')

export const isKernelAnsweredTerminalReply = (data: string): boolean => {
  if (!data || !KERNEL_REPLY_RE.test(data)) return false
  if (CPR_ONLY_RE.test(data) && LEGACY_MODIFIED_F3_RE.test(data)) return false
  return true
}

interface ParsedKeySeq {
  key: number
  mods: number
  event: number
  kind: 'csi-u' | 'tilde'
}

const KITTY_KEY_TOKEN_RE = new RegExp(`${ESC}\\[[\\d;:]*[u~]`, 'gu')

const parseSubParams = (field: string | undefined): number[] | null => {
  if (field === undefined) return []
  const parts = field.split(':')
  const out: number[] = []
  for (const part of parts) {
    if (part === '') {
      out.push(0)
      continue
    }
    if (!/^\d+$/.test(part)) return null
    const value = Number(part)
    if (!Number.isSafeInteger(value)) return null
    out.push(value)
  }
  return out
}

const parseKittyCsiU = (seq: string): ParsedKeySeq | null => {
  const body = seq.slice(2, -1)
  if (!body || !/^[\d;:]*$/.test(body)) return null
  const fields = body.split(';')
  if (fields.length > 3) return null
  const keyParts = parseSubParams(fields[0])
  if (!keyParts?.[0]) return null
  const modParts = parseSubParams(fields[1])
  if (!modParts) return null
  return {
    key: keyParts[0],
    mods: modParts[0] || 1,
    event: modParts[1] || 1,
    kind: 'csi-u',
  }
}

const parseTildeKey = (seq: string): ParsedKeySeq | null => {
  const body = seq.slice(2, -1)
  if (!body || !/^[\d;:]*$/.test(body)) return null
  const fields = body.split(';')
  if (fields.length > 3) return null
  const first = parseSubParams(fields[0])
  if (!first || first.length !== 1 || !first[0]) return null
  const modParts = parseSubParams(fields[1])
  if (!modParts) return null
  const mods = modParts[0] || 1
  const event = modParts[1] || 1
  if (first[0] === 27 && fields.length === 3) {
    const keyParts = parseSubParams(fields[2])
    if (!keyParts?.[0]) return null
    return { key: keyParts[0], mods, event, kind: 'tilde' }
  }
  return { key: first[0], mods, event, kind: 'tilde' }
}

const parseKeySeqList = (data: string): ParsedKeySeq[] | null => {
  if (!data.startsWith(ESC)) return null
  const tokens = data.match(KITTY_KEY_TOKEN_RE)
  if (!tokens || tokens.join('') !== data) return null
  const parsed: ParsedKeySeq[] = []
  for (const token of tokens) {
    const seq = token.endsWith('u') ? parseKittyCsiU(token) : parseTildeKey(token)
    if (!seq) return null
    parsed.push(seq)
  }
  return parsed.length > 0 ? parsed : null
}

// Kitty modifier param is 1 + bitmask; ignore CapsLock (64) and NumLock (128).
const effectiveMods = (mods: number): number => (mods - 1) & ~(64 | 128)

export const isKittyKeyReleaseSeq = (data: string): boolean => {
  const seqs = parseKeySeqList(data)
  return seqs?.every((seq) => seq.event === 3) ?? false
}

const matchesCtrlKey = (data: string, c0: string, codePoint: number): boolean => {
  if (!data) return false
  if (c0 && data === c0) return true
  const seqs = parseKeySeqList(data)
  if (!seqs || seqs.length !== 1) return false
  const seq = seqs[0]
  if (!seq) return false
  return seq.key === codePoint && seq.event !== 3 && effectiveMods(seq.mods) === 4
}

export const isCtrlXSeq = (data: string): boolean => matchesCtrlKey(data, '\u0018', 120)

export const isCtrlNSeq = (data: string): boolean => matchesCtrlKey(data, '\u000e', 110)

export const isCtrlSSeq = (data: string): boolean => matchesCtrlKey(data, '\u0013', 115)

// Matches Kitty CSI-u (`\x1b[13;5u`) and modifyOtherKeys (`\x1b[27;5;13~`) Ctrl+Enter.
export const isCtrlEnterSeq = (data: string): boolean => matchesCtrlKey(data, '', 13)

// Rapid Ctrl+X Ctrl+S / Ctrl+X Enter may arrive coalesced in one chunk (e.g. `\x18\x13`).
export const isCtrlXSubmitSeq = (data: string): boolean => {
  if (!data) return false
  if (!data.startsWith(ESC)) {
    for (let i = 0; i < data.length - 1; i++) {
      if (data.charCodeAt(i) === 0x18) {
        const next = data.charCodeAt(i + 1)
        if (next === 0x13 || next === 0x0d) return true
      }
    }
    return false
  }
  const seqs = parseKeySeqList(data)
  if (!seqs || seqs.length < 2) return false
  const isCtrl = (seq: ParsedKeySeq, key: number) =>
    seq.key === key && seq.event !== 3 && effectiveMods(seq.mods) === 4
  for (let i = 0; i < seqs.length - 1; i++) {
    const prev = seqs[i]
    const next = seqs[i + 1]
    if (
      prev &&
      next &&
      isCtrl(prev, 120) &&
      (isCtrl(next, 115) || (next.key === 13 && next.event !== 3 && effectiveMods(next.mods) === 0))
    ) {
      return true
    }
  }
  return false
}

export const isSubmitEnterSeq = (data: string): boolean => {
  if (!data) return false
  if (PLAIN_ENTER_RE.test(data)) return true
  const seqs = parseKeySeqList(data)
  return (
    seqs?.every((seq) => seq.key === 13 && seq.event !== 3 && effectiveMods(seq.mods) === 0) ??
    false
  )
}

export const isModifiedNewlineSeq = (data: string): boolean => {
  if (!data) return false
  if (MODIFIED_NEWLINE_LEGACY_RE.test(data)) return true
  const seqs = parseKeySeqList(data)
  return (
    seqs?.every(
      (seq) =>
        (seq.key === 13 || seq.key === 10 || seq.key === 106 || seq.key === 74) &&
        seq.event !== 3 &&
        (effectiveMods(seq.mods) & (1 | 2 | 4 | 8)) !== 0
    ) ?? false
  )
}

export const isDraftClearControlSeq = (data: string): boolean => {
  if (!data) return false
  if (
    data === '\u0003' ||
    data === '\u0015' ||
    data === '\u0004' ||
    data === '\u0013' ||
    data === ESC
  ) {
    return true
  }
  const seqs = parseKeySeqList(data)
  return (
    seqs?.every((seq) => {
      if (seq.kind !== 'csi-u' || seq.event === 3) return false
      const mods = effectiveMods(seq.mods)
      if (seq.key === 27) return mods === 0
      if (seq.key === 99 || seq.key === 117 || seq.key === 100 || seq.key === 115) {
        return mods === 4
      }
      return false
    }) ?? false
  )
}

export const isBackspaceSeq = (data: string): boolean => {
  if (!data) return false
  if (BACKSPACE_LEGACY_RE.test(data)) return true
  const seqs = parseKeySeqList(data)
  return (
    seqs?.every(
      (seq) => seq.kind === 'csi-u' && (seq.key === 127 || seq.key === 8) && seq.event !== 3
    ) ?? false
  )
}

export const isForwardDeleteSeq = (data: string): boolean => {
  if (!data) return false
  const seqs = parseKeySeqList(data)
  return (
    seqs?.every(
      (seq) =>
        seq.event !== 3 &&
        ((seq.kind === 'tilde' && seq.key === 3) || (seq.kind === 'csi-u' && seq.key === 57349))
    ) ?? false
  )
}

const META_BACKSPACE_RE = new RegExp(`^(?:${ESC}[${BS}${DEL}])+$`, 'u')

// Word/line deletes (macOS Option+Backspace sends ESC DEL; Kitty adds a modifier param) remove an
// unknown span, so draft tracking must re-sync against the rendered composer rather than counting.
export const isWordDeleteSeq = (data: string): boolean => {
  if (!data) return false
  if (META_BACKSPACE_RE.test(data)) return true
  const seqs = parseKeySeqList(data)
  return (
    seqs?.every(
      (seq) =>
        seq.event !== 3 &&
        effectiveMods(seq.mods) !== 0 &&
        ((seq.kind === 'csi-u' && (seq.key === 127 || seq.key === 8 || seq.key === 57349)) ||
          (seq.kind === 'tilde' && seq.key === 3))
    ) ?? false
  )
}

const isControlCodePoint = (ch: string): boolean => {
  const code = ch.codePointAt(0) ?? 0
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
}

export const stripTerminalInputControls = (data: string): string => {
  let out = ''
  for (const ch of data
    .replace(OSC_SEQ_RE, '')
    .replace(STRING_SEQ_RE, '')
    .replace(TERMINAL_CSI_SEQ_RE, '')
    .replace(C1_CSI_SEQ_RE, '')
    .replace(SS3_SEQ_RE, '')
    .replace(ESC_SEQ_RE, '')) {
    if (!isControlCodePoint(ch)) out += ch
  }
  return out
}
