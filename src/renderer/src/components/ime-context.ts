import type { Terminal } from '@xterm/xterm'
import {
  isBackspaceSeq,
  isDraftClearControlSeq,
  isForwardDeleteSeq,
  isKittyKeyReleaseSeq,
  isModifiedNewlineSeq,
  isSubmitEnterSeq,
  isTerminalProtocolReply,
  stripTerminalInputControls,
  TERMINAL_CSI_SEQ_RE,
} from '../../../shared/terminal.ts'

const ESC = '\u001b'
const MAX_CONTEXT_CODE_POINTS = 32
const IME_SETTLE_FALLBACK_MS = 60

const PLAIN_KITTY_BACKSPACE_RE = new RegExp(`^(?:${ESC}\\[(?:8|127)(?:;1(?::[12])?)?u)+$`, 'u')
const KITTY_CSI_U_TOKEN_RE = new RegExp(
  `^${ESC}\\[(\\d+)(?::(\\d+))?(?::\\d+)?(?:;(\\d+)(?::(\\d+))?)?u$`,
  'u'
)

const decodeKittyPrintableText = (data: string): string | null => {
  if (!data.startsWith(ESC)) return null
  const tokens = data.match(TERMINAL_CSI_SEQ_RE)
  if (!tokens || tokens.join('') !== data) return null
  let text = ''
  for (const token of tokens) {
    const match = KITTY_CSI_U_TOKEN_RE.exec(token)
    if (!match) return null
    const key = Number(match[1])
    const shifted = match[2] ? Number(match[2]) : 0
    const mods = ((match[3] ? Number(match[3]) : 1) - 1) & ~(64 | 128)
    const event = match[4] ? Number(match[4]) : 1
    if (event === 3 || key < 32 || key === 127 || key >= 57344) return null
    if (mods === 0) {
      text += String.fromCodePoint(key)
    } else if (mods === 1 && shifted >= 32) {
      text += String.fromCodePoint(shifted)
    } else {
      return null
    }
  }
  return text || null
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
  if (!data || isTerminalProtocolReply(data) || isKittyKeyReleaseSeq(data)) return null

  if (isForwardDeleteSeq(data)) return prev

  if (isBackspaceSeq(data)) {
    if (!PLAIN_KITTY_BACKSPACE_RE.test(data) && data.startsWith(ESC)) return ''
    const count = data.startsWith(ESC)
      ? (data.match(TERMINAL_CSI_SEQ_RE)?.length ?? 1)
      : data.length
    const chars = [...prev]
    const nextLen = Math.max(0, chars.length - count)
    return chars.slice(0, nextLen).join('')
  }

  if (isSubmitEnterSeq(data) || isModifiedNewlineSeq(data) || isDraftClearControlSeq(data)) {
    return ''
  }

  const hadBracketedPaste = data.includes(`${ESC}[200~`) || data.includes(`${ESC}[201~`)
  const unbracketed = data.replaceAll(`${ESC}[200~`, '').replaceAll(`${ESC}[201~`, '')

  let printableInput = unbracketed
  if (!hadBracketedPaste && unbracketed.includes(ESC)) {
    const kittyText = decodeKittyPrintableText(unbracketed)
    if (kittyText === null) {
      // Navigation, function keys, and modified shortcuts invalidate linear caret context.
      return ''
    }
    printableInput = kittyText
  }

  // Line breaks or C0 control keys (Tab, Ctrl+W/A/E, etc.) start a fresh context.
  if (!hadBracketedPaste && hasControlChar(printableInput)) return ''

  // Treat pasted newlines/tabs as token separators before stripping remaining control sequences.
  const stripped = stripTerminalInputControls(printableInput.replace(/[\r\n\t]/g, ' '))

  if (!stripped) return ''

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
