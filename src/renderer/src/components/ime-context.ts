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

const matchKittyTokens = (data: string): string[] | null => {
  if (!data.startsWith(ESC)) return null
  const tokens = data.match(TERMINAL_CSI_SEQ_RE)
  return tokens && tokens.join('') === data ? tokens : null
}

const isPlainKittyBackspace = (tokens: string[]): boolean =>
  tokens.every((token) => {
    const parsed = parseKittyKeyToken(token)
    if (!parsed || parsed.event === 3) return false
    const mods = (parsed.mods - 1) & ~(64 | 128)
    return (parsed.key === 8 || parsed.key === 127) && mods === 0
  })

const decodeKittyPrintableText = (tokens: string[]): string | null => {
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
    let count = data.length
    if (data.startsWith(ESC)) {
      const tokens = matchKittyTokens(data)
      if (!tokens || !isPlainKittyBackspace(tokens)) return ''
      count = tokens.length
    }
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
    const tokens = matchKittyTokens(unbracketed)
    const kittyText = tokens ? decodeKittyPrintableText(tokens) : null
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
 * Returns the surrounding text mirrored into xterm's helper `<textarea>` (caret collapsed at end).
 *
 * macOS Simplified Pinyin (`SCIM`) classifies `.` as half-width or full-width `。` using the
 * surrounding token via `NSTextInputClient` (`selectedRange` / `attributedSubstringForProposedRange:`).
 * Mirroring only one character at document offset 0 (e.g. `4` after typing `0.4`) hides the numeric
 * token and word boundary, causing version strings like `0.4.1` to become `0。4。1`. Prefixing a
 * space keeps the caret off offset 0 and exposes the trailing token (` 0.4` vs ` 好`).
 */
export const getTextareaContextValue = (contextBuffer: string): string =>
  contextBuffer ? ` ${contextBuffer}` : ''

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

export interface TerminalImeContextHandle {
  handleKeyEvent: (event: KeyboardEvent) => boolean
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
      handleKeyEvent: () => true,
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
  let nativeInputPending = false
  let syncTimer: number | null = null
  let settleTimer: number | null = null
  let pendingInsertTimer: number | null = null
  let pendingDirectInsert: { fallback: string; done: boolean } | null = null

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

  const clearPendingInsert = () => {
    if (pendingInsertTimer !== null) {
      window.clearTimeout(pendingInsertTimer)
      pendingInsertTimer = null
    }
    pendingDirectInsert = null
  }

  const syncTextarea = () => {
    syncTimer = null
    if (disposed || isComposing || imeSettling || imeKeyPending || nativeInputPending) return
    if (document.activeElement !== textarea) return
    const expected = getTextareaContextValue(contextBuffer)
    if (
      textarea.value !== expected ||
      textarea.selectionStart !== expected.length ||
      textarea.selectionEnd !== expected.length
    ) {
      if (textarea.value !== expected) {
        textarea.value = expected
      }
      textarea.setSelectionRange(expected.length, expected.length)
      textarea.dispatchEvent(new Event('select', { bubbles: true }))
      textarea.ownerDocument?.dispatchEvent(new Event('selectionchange'))
    }
  }

  const scheduleSync = () => {
    if (disposed || isComposing || imeSettling || imeKeyPending || nativeInputPending) return
    clearSyncTimer()
    syncTimer = window.setTimeout(syncTextarea, 0)
  }

  const armSettleFallback = () => {
    clearSettleTimer()
    settleTimer = window.setTimeout(() => {
      settleTimer = null
      imeSettling = false
      imeKeyPending = false
      nativeInputPending = false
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

  const onBeforeInput = (e: Event) => {
    const pending = pendingDirectInsert
    let directText: string | null = null
    if (pending) {
      pending.done = true
      clearPendingInsert()
      const inputEvent = e as InputEvent
      if (!isComposing && (!inputEvent.inputType || inputEvent.inputType === 'insertText')) {
        e.preventDefault()
        e.stopPropagation()
        directText = inputEvent.data || pending.fallback
      }
    }
    // Defer textarea writes until Blink finishes applying insertText / insertCompositionText.
    nativeInputPending = true
    clearSyncTimer()
    if (directText) {
      term.input(directText, true)
      clearSyncTimer()
    }
    syncTimer = window.setTimeout(() => {
      nativeInputPending = false
      syncTextarea()
    }, 0)
  }

  const onInput = () => {
    nativeInputPending = false
    if (!isComposing) scheduleSync()
  }

  const onCompositionStart = () => {
    isComposing = true
    imeSettling = false
    clearPendingInsert()
    clearSyncTimer()
    clearSettleTimer()
  }

  const onCompositionEnd = () => {
    isComposing = false
    imeSettling = true
    clearSyncTimer()
    armSettleFallback()
  }

  const onFocus = () => {
    if (!isComposing && !imeSettling && !imeKeyPending) syncTextarea()
  }

  const onBlur = () => {
    contextBuffer = ''
    isComposing = false
    imeSettling = false
    imeKeyPending = false
    nativeInputPending = false
    clearPendingInsert()
    clearSyncTimer()
    clearSettleTimer()
  }

  textarea.addEventListener('keydown', onKeyDown, true)
  textarea.addEventListener('beforeinput', onBeforeInput, true)
  textarea.addEventListener('input', onInput, true)
  textarea.addEventListener('compositionstart', onCompositionStart, true)
  textarea.addEventListener('compositionend', onCompositionEnd, true)
  textarea.addEventListener('focus', onFocus)
  textarea.addEventListener('blur', onBlur)

  return {
    handleKeyEvent(event: KeyboardEvent) {
      if (disposed) return true
      if (event.type === 'keydown') {
        if (!shouldDeferKeyToBeforeInput(event)) return true
        const pending = { fallback: event.key, done: false }
        pendingDirectInsert = pending
        if (pendingInsertTimer !== null) window.clearTimeout(pendingInsertTimer)
        pendingInsertTimer = window.setTimeout(() => {
          pendingInsertTimer = null
          if (pendingDirectInsert === pending) pendingDirectInsert = null
          if (!pending.done && !disposed) term.input(pending.fallback, true)
        }, 0)
        // Do not preventDefault: Blink must run the keydown default action to emit beforeinput.
        return false
      }
      if (event.type === 'keypress' && pendingDirectInsert) {
        if (event.charCode) {
          // Non-IME international layout: let xterm's _keyPress emit the character and skip beforeinput.
          pendingDirectInsert.done = true
          clearPendingInsert()
          return true
        }
        event.preventDefault()
        return false
      }
      return true
    },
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
      if (!isComposing && !nativeInputPending) {
        // Non-IME keystrokes (including Kitty CSI-u, which preventDefaults native insertion) have
        // already been read by xterm; sync immediately so a fast following IME punctuation key
        // sees the updated surrounding context before its NSEvent reaches the IME.
        syncTextarea()
      }
      // Normalize after native keypress/insertText and xterm's composition/229 timers settle.
      scheduleSync()
    },
    reset() {
      contextBuffer = ''
      isComposing = false
      imeSettling = false
      imeKeyPending = false
      nativeInputPending = false
      clearPendingInsert()
      clearSyncTimer()
      clearSettleTimer()
      if (!disposed && document.activeElement === textarea) {
        textarea.value = ''
        textarea.setSelectionRange(0, 0)
      }
    },
    dispose() {
      disposed = true
      clearPendingInsert()
      clearSyncTimer()
      clearSettleTimer()
      textarea.removeEventListener('keydown', onKeyDown, true)
      textarea.removeEventListener('beforeinput', onBeforeInput, true)
      textarea.removeEventListener('input', onInput, true)
      textarea.removeEventListener('compositionstart', onCompositionStart, true)
      textarea.removeEventListener('compositionend', onCompositionEnd, true)
      textarea.removeEventListener('focus', onFocus)
      textarea.removeEventListener('blur', onBlur)
    },
  }
}
