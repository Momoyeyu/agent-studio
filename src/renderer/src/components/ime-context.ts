import type { Terminal } from '@xterm/xterm'

const ESC = '\u001b'
const BEL = '\u0007'
const MAX_CONTEXT_CODE_POINTS = 32
const IME_SETTLE_FALLBACK_MS = 60

// Pure terminal protocol replies emitted automatically by xterm.js (never user keystrokes).
const TERMINAL_PROTOCOL_RE = new RegExp(
  `^(?:${ESC}\\[[IO]|${ESC}\\[\\d+;\\d+R|${ESC}\\[[?>=][\\d;]*c|${ESC}P>\\|[^${ESC}]*${ESC}\\\\|${ESC}\\]\\d+;[^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[<\\d+;\\d+;\\d+[Mm]|${ESC}\\[M[\\s\\S]{3})+$`,
  'u'
)
const FORWARD_DELETE_RE = new RegExp(`^(?:${ESC}\\[3~)+$`, 'u')
const SHIFT_ENTER_RE = new RegExp(`^(?:${ESC}\\r|${ESC}\\[13;2u|${ESC}\\[27;2;13~)$`, 'u')
const CSI_SEQ_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'gu')
const OSC_SEQ_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'gu')
const ESC_SEQ_RE = new RegExp(`${ESC}[O][A-Z]|${ESC}[\\s\\S]`, 'gu')

const isBackspaceOnly = (value: string): boolean => {
  if (value.length === 0) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code !== 0x08 && code !== 0x7f) return false
  }
  return true
}

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) return true
  }
  return false
}

const splitTrailingToken = (value: string): { hadSeparator: boolean; trailing: string } => {
  let hadSeparator = false
  let lastSeparatorEnd = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? ''
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || /\s/.test(ch)) {
      hadSeparator = true
      lastSeparatorEnd = i + 1
    }
  }
  return { hadSeparator, trailing: value.slice(lastSeparatorEnd) }
}

const takeLastCodePoints = (value: string, max: number): string => {
  const chars = [...value]
  if (chars.length <= max) return value
  return chars.slice(-max).join('')
}

/**
 * Tracks the trailing non-whitespace user input segment before the terminal cursor so we can keep
 * xterm's hidden helper `<textarea>` synchronized with the immediately preceding character.
 *
 * Returns `null` when `data` is an automated terminal protocol reply that should not alter context.
 */
export const advanceImeContext = (prev: string, data: string): string | null => {
  if (!data || TERMINAL_PROTOCOL_RE.test(data)) return null

  if (FORWARD_DELETE_RE.test(data)) return prev

  if (isBackspaceOnly(data)) {
    const chars = [...prev]
    const nextLen = Math.max(0, chars.length - data.length)
    return chars.slice(0, nextLen).join('')
  }

  if (SHIFT_ENTER_RE.test(data)) return ''

  const hadBracketedPaste = data.includes(`${ESC}[200~`) || data.includes(`${ESC}[201~`)
  const unbracketed = data.replaceAll(`${ESC}[200~`, '').replaceAll(`${ESC}[201~`, '')

  // Non-paste escape sequences (arrows, Esc, Home/End, Alt-navigation, function keys) invalidate
  // linear character context before the caret.
  if (!hadBracketedPaste && unbracketed.includes(ESC)) return ''

  const stripped = unbracketed
    .replace(OSC_SEQ_RE, '')
    .replace(CSI_SEQ_RE, '')
    .replace(ESC_SEQ_RE, '')

  if (!stripped) return ''

  // Line breaks or C0 control keys (Enter, Tab, Ctrl+C/U/W/A/E/D, etc.) start a fresh context.
  if (!hadBracketedPaste && hasControlChar(stripped)) return ''

  // Split on any control char or whitespace (including spaces and pasted newlines); keep only
  // the trailing non-whitespace token because punctuation after whitespace is never numeric.
  const { hadSeparator, trailing } = splitTrailingToken(stripped)
  if (hadSeparator) {
    return takeLastCodePoints(trailing, MAX_CONTEXT_CODE_POINTS)
  }

  return takeLastCodePoints(prev + stripped, MAX_CONTEXT_CODE_POINTS)
}

/**
 * Returns the single Unicode code point immediately preceding the cursor for xterm's helper
 * `<textarea>`. Keeping exactly one character in the textarea gives macOS `NSTextInputClient`
 * (`selectedRange` / `attributedSubstringForProposedRange:`) accurate surrounding context for
 * context-aware IME punctuation (e.g. `1.` and `12:30` under Chinese Pinyin) while fitting inside
 * xterm's single-cell textarea box and avoiding multi-char replacement duplication.
 */
export const getTextareaContextChar = (contextBuffer: string): string => {
  if (!contextBuffer) return ''
  const chars = [...contextBuffer]
  return chars[chars.length - 1] ?? ''
}

export interface TerminalImeContextHandle {
  onTerminalData: (data: string) => void
  reset: () => void
  dispose: () => void
}

export const attachTerminalImeContext = (
  term: Terminal,
  enabled = true
): TerminalImeContextHandle => {
  // Only enable the helper-textarea context patch on macOS (NSTextInputClient);
  // mutating textarea value/selection around composition disrupts Windows 11 TSF IMEs.
  const textarea = enabled ? term.textarea : undefined
  if (!textarea) {
    return {
      onTerminalData: () => undefined,
      reset: () => undefined,
      dispose: () => undefined,
    }
  }

  let disposed = false
  let contextBuffer = ''
  let isComposing = false
  let imeSettling = false
  let imeKeyPending = false
  let syncTimer: number | null = null
  let settleTimer: number | null = null

  const clearSyncTimer = () => {
    if (syncTimer !== null) {
      window.clearTimeout(syncTimer)
      syncTimer = null
    }
  }

  const clearSettleTimer = () => {
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer)
      settleTimer = null
    }
  }

  const syncTextarea = () => {
    syncTimer = null
    if (disposed || isComposing || imeSettling || imeKeyPending) return
    if (document.activeElement !== textarea) return
    if (textarea.selectionStart !== textarea.selectionEnd) return
    const expected = getTextareaContextChar(contextBuffer)
    if (
      textarea.value !== expected ||
      textarea.selectionStart !== expected.length ||
      textarea.selectionEnd !== expected.length
    ) {
      textarea.value = expected
      textarea.setSelectionRange(expected.length, expected.length)
    }
  }

  const scheduleSync = () => {
    if (disposed || isComposing || imeSettling || imeKeyPending) return
    clearSyncTimer()
    syncTimer = window.setTimeout(syncTextarea, 0)
  }

  const armSettleFallback = () => {
    clearSettleTimer()
    settleTimer = window.setTimeout(() => {
      settleTimer = null
      imeSettling = false
      imeKeyPending = false
      scheduleSync()
    }, IME_SETTLE_FALLBACK_MS)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) {
      imeKeyPending = true
      clearSyncTimer()
      armSettleFallback()
    }
  }

  const onCompositionStart = () => {
    isComposing = true
    imeSettling = false
    clearSyncTimer()
    clearSettleTimer()
  }

  const onCompositionEnd = () => {
    isComposing = false
    imeSettling = true
    clearSyncTimer()
    armSettleFallback()
  }

  const onBlur = () => {
    contextBuffer = ''
    isComposing = false
    imeSettling = false
    imeKeyPending = false
    clearSyncTimer()
    clearSettleTimer()
  }

  textarea.addEventListener('keydown', onKeyDown, true)
  textarea.addEventListener('compositionstart', onCompositionStart, true)
  textarea.addEventListener('compositionend', onCompositionEnd, true)
  textarea.addEventListener('blur', onBlur)

  return {
    onTerminalData(data: string) {
      if (disposed) return
      const next = advanceImeContext(contextBuffer, data)
      if (next === null) return
      contextBuffer = next
      if (imeSettling || imeKeyPending) {
        imeSettling = false
        imeKeyPending = false
        clearSettleTimer()
      }
      scheduleSync()
    },
    reset() {
      contextBuffer = ''
      isComposing = false
      imeSettling = false
      imeKeyPending = false
      clearSyncTimer()
      clearSettleTimer()
      if (!disposed && document.activeElement === textarea) {
        textarea.value = ''
        textarea.setSelectionRange(0, 0)
      }
    },
    dispose() {
      disposed = true
      clearSyncTimer()
      clearSettleTimer()
      textarea.removeEventListener('keydown', onKeyDown, true)
      textarea.removeEventListener('compositionstart', onCompositionStart, true)
      textarea.removeEventListener('compositionend', onCompositionEnd, true)
      textarea.removeEventListener('blur', onBlur)
    },
  }
}
