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

const KITTY_REPORT_EVENT_TYPES = 0b00010
const KITTY_REPORT_ALTERNATE_KEYS = 0b00100
const KITTY_REPORT_ALL_KEYS_AS_ESCAPE_CODES = 0b01000
const KITTY_REPORT_ASSOCIATED_TEXT = 0b10000

type KittyKeyEventType = 1 | 2 | 3

const deferredKeyIdentity = (event: Pick<KeyboardEvent, 'code' | 'key' | 'keyCode'>): string => {
  if (event.code) return `code:${event.code}`
  if (event.keyCode) return `keyCode:${event.keyCode}`
  return `key:${event.key}`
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

  let keyCode: number | undefined
  if (event.shiftKey && event.code) {
    if (event.code.startsWith('Digit') && event.code.length === 6) {
      const digit = event.code.charAt(5)
      if (digit >= '0' && digit <= '9') keyCode = digit.charCodeAt(0)
    } else if (event.code.startsWith('Key') && event.code.length === 4) {
      keyCode = event.code.charAt(3).toLowerCase().charCodeAt(0)
    }
  }
  const textCode = event.key.codePointAt(0) ?? 0
  if (keyCode === undefined) {
    keyCode = textCode >= 65 && textCode <= 90 ? textCode + 32 : textCode
  }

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
    if (modifiers > 0) {
      seq += modifiers
    } else if (needsEventType) {
      seq += '1'
    }
    if (needsEventType) {
      seq += `:${eventType}`
    }
  }
  if (associatedText !== undefined) {
    seq += `;${associatedText}`
  }
  return `${seq}u`
}

interface PendingDirectInsert {
  identity: string
  code: string
  fallback: string
  shiftKey: boolean
  repeat: boolean
  done: boolean
}

export interface TerminalImeContextHandle {
  handleKeyEvent: (event: KeyboardEvent) => boolean
  onTerminalData: (data: string) => void
  reset: () => void
  dispose: () => void
}

export const attachTerminalImeContext = (
  term: Terminal,
  enabled = true,
  getKittyFlags: () => number = () => 0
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

  let isDisposed = false
  let contextBuffer = ''
  let isComposing = false
  let isImeSettling = false
  let isImeKeyPending = false
  let isNativeInputPending = false
  let syncTimer: number | null = null
  let settleTimer: number | null = null
  let pendingInsertTimer: number | null = null
  let pendingDirectInsert: PendingDirectInsert | null = null
  const deferredKeyUps = new Map<string, { key: string; code: string; shiftKey: boolean }>()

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

  const commitDeferredKey = (pendingInsert: PendingDirectInsert, text: string) => {
    pendingInsert.done = true
    if (pendingDirectInsert === pendingInsert) clearPendingInsert()
    deferredKeyUps.set(pendingInsert.identity, {
      key: text,
      code: pendingInsert.code,
      shiftKey: pendingInsert.shiftKey,
    })
    if (!text) return
    const encoded = encodeDeferredKittyKey(
      { key: text, code: pendingInsert.code, shiftKey: pendingInsert.shiftKey },
      getKittyFlags(),
      pendingInsert.repeat ? 2 : 1
    )
    term.input(encoded ?? text, true)
  }

  const syncTextarea = () => {
    syncTimer = null
    if (isDisposed || isComposing || isImeSettling || isImeKeyPending || isNativeInputPending)
      return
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
    if (isDisposed || isComposing || isImeSettling || isImeKeyPending || isNativeInputPending)
      return
    clearSyncTimer()
    syncTimer = window.setTimeout(syncTextarea, 0)
  }

  const armSettleFallback = () => {
    clearSettleTimer()
    settleTimer = window.setTimeout(() => {
      settleTimer = null
      isImeSettling = false
      isImeKeyPending = false
      isNativeInputPending = false
      scheduleSync()
    }, IME_SETTLE_FALLBACK_MS)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) {
      isImeKeyPending = true
      clearSyncTimer()
      armSettleFallback()
    }
  }

  const onBeforeInput = (e: Event) => {
    const pendingInsert = pendingDirectInsert
    // Defer textarea writes until Blink finishes applying insertText / insertCompositionText.
    isNativeInputPending = true
    clearSyncTimer()
    if (pendingInsert) {
      const inputEvent = e as InputEvent
      if (!isComposing && (!inputEvent.inputType || inputEvent.inputType === 'insertText')) {
        e.preventDefault()
        e.stopPropagation()
        commitDeferredKey(pendingInsert, inputEvent.data ?? pendingInsert.fallback)
        clearSyncTimer()
      } else {
        pendingInsert.done = true
        clearPendingInsert()
      }
    }
    syncTimer = window.setTimeout(() => {
      isNativeInputPending = false
      syncTextarea()
    }, 0)
  }

  const onInput = () => {
    isNativeInputPending = false
    if (!isComposing) scheduleSync()
  }

  const onCompositionStart = () => {
    isComposing = true
    isImeSettling = false
    clearPendingInsert()
    clearSyncTimer()
    clearSettleTimer()
  }

  const onCompositionEnd = () => {
    isComposing = false
    isImeSettling = true
    clearSyncTimer()
    armSettleFallback()
  }

  const onFocus = () => {
    if (!isComposing && !isImeSettling && !isImeKeyPending) syncTextarea()
  }

  const onBlur = () => {
    contextBuffer = ''
    isComposing = false
    isImeSettling = false
    isImeKeyPending = false
    isNativeInputPending = false
    clearPendingInsert()
    deferredKeyUps.clear()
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
      if (isDisposed) return true
      if (event.type === 'keydown') {
        if (!shouldDeferKeyToBeforeInput(event)) return true
        const pendingInsert: PendingDirectInsert = {
          identity: deferredKeyIdentity(event),
          code: event.code ?? '',
          fallback: event.key,
          shiftKey: Boolean(event.shiftKey),
          repeat: Boolean(event.repeat),
          done: false,
        }
        pendingDirectInsert = pendingInsert
        if (pendingInsertTimer !== null) window.clearTimeout(pendingInsertTimer)
        pendingInsertTimer = window.setTimeout(() => {
          pendingInsertTimer = null
          if (pendingDirectInsert === pendingInsert) pendingDirectInsert = null
          if (!pendingInsert.done && !isDisposed)
            commitDeferredKey(pendingInsert, pendingInsert.fallback)
        }, 0)
        // Do not preventDefault: Blink must run the keydown default action to emit beforeinput.
        return false
      }
      if (event.type === 'keypress' && pendingDirectInsert) {
        if (pendingDirectInsert.fallback.length > 1 || event.charCode > 0xffff) {
          // xterm's _keyPress truncates charCode via String.fromCharCode (U+1F600 -> U+F600);
          // let beforeinput (or the 0ms fallback) emit the full code point instead.
          event.preventDefault()
          return false
        }
        if (event.charCode) {
          // Skip xterm's raw _keyPress without canceling the event: Blink still dispatches
          // beforeinput, where we intercept once and encode per the active Kitty flags.
          return false
        }
        event.preventDefault()
        return false
      }
      if (event.type === 'keyup') {
        const identity = deferredKeyIdentity(event)
        if (pendingDirectInsert && pendingDirectInsert.identity === identity) {
          commitDeferredKey(pendingDirectInsert, pendingDirectInsert.fallback)
        }
        const released = deferredKeyUps.get(identity)
        if (!released) return true
        deferredKeyUps.delete(identity)
        const release = encodeDeferredKittyKey(
          { key: released.key, code: released.code, shiftKey: Boolean(event.shiftKey) },
          getKittyFlags(),
          3
        )
        if (release) term.input(release, true)
        return false
      }
      return true
    },
    onTerminalData(data: string) {
      if (isDisposed) return
      const next = advanceImeContext(contextBuffer, data)
      if (next === null) return
      contextBuffer = next
      if (isImeSettling || isImeKeyPending) {
        isImeSettling = false
        isImeKeyPending = false
        clearSettleTimer()
      }
      if (!isComposing && !isNativeInputPending) {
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
      isImeSettling = false
      isImeKeyPending = false
      isNativeInputPending = false
      clearPendingInsert()
      deferredKeyUps.clear()
      clearSyncTimer()
      clearSettleTimer()
      if (!isDisposed && document.activeElement === textarea) {
        textarea.value = ''
        textarea.setSelectionRange(0, 0)
      }
    },
    dispose() {
      isDisposed = true
      clearPendingInsert()
      deferredKeyUps.clear()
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
