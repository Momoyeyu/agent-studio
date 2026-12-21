import type { Terminal } from '@xterm/xterm'
import { advanceImeContext, getTextareaContextValue } from './ime-caret-context.ts'

export interface TerminalImeContextHandle {
  onTerminalData: (data: string) => void
  reset: () => void
  dispose: () => void
}

const IME_SETTLE_FALLBACK_MS = 60

type CapturedEventName = 'keydown' | 'beforeinput' | 'input' | 'compositionstart' | 'compositionend'
type UncapturedEventName = 'focus' | 'blur'
type TextareaListeners = Record<CapturedEventName | UncapturedEventName, EventListener>

const bindTextareaListeners = (textarea: HTMLTextAreaElement, listeners: TextareaListeners) => {
  const captured: CapturedEventName[] = [
    'keydown',
    'beforeinput',
    'input',
    'compositionstart',
    'compositionend',
  ]
  const uncaptured: UncapturedEventName[] = ['focus', 'blur']
  for (const name of captured) textarea.addEventListener(name, listeners[name], true)
  for (const name of uncaptured) textarea.addEventListener(name, listeners[name])
  return () => {
    for (const name of captured) textarea.removeEventListener(name, listeners[name], true)
    for (const name of uncaptured) textarea.removeEventListener(name, listeners[name])
  }
}

interface MirrorState {
  buffer: string
  isComposing: boolean
  isSettling: boolean
  isImeKeyPending: boolean
  isNativeInputPending: boolean
}

interface MirrorHandlers {
  clearSyncTimer: () => void
  clearSettleTimer: () => void
  armSettleFallback: () => void
  scheduleSync: () => void
  sync: () => void
  deferSyncTimer: (callback: () => void) => void
  resetFlags: () => void
}

const writeTextareaContext = (textarea: HTMLTextAreaElement, buffer: string) => {
  const expected = getTextareaContextValue(buffer)
  if (
    textarea.value === expected &&
    textarea.selectionStart === expected.length &&
    textarea.selectionEnd === expected.length
  ) {
    return
  }
  if (textarea.value !== expected) textarea.value = expected
  textarea.setSelectionRange(expected.length, expected.length)
  textarea.dispatchEvent(new Event('select', { bubbles: true }))
  textarea.ownerDocument?.dispatchEvent(new Event('selectionchange'))
}

const createMirrorListeners = (
  state: MirrorState,
  handlers: MirrorHandlers
): TextareaListeners => ({
  keydown: (event) => {
    const e = event as KeyboardEvent
    if (e.isComposing || e.keyCode === 229) {
      state.isImeKeyPending = true
      handlers.clearSyncTimer()
      handlers.armSettleFallback()
    }
  },
  // Defer textarea writes until the web engine finishes applying insertText / insertCompositionText.
  beforeinput: () => {
    state.isNativeInputPending = true
    handlers.clearSyncTimer()
    handlers.deferSyncTimer(() => {
      state.isNativeInputPending = false
      handlers.sync()
    })
  },
  input: () => {
    state.isNativeInputPending = false
    if (!state.isComposing) handlers.scheduleSync()
  },
  compositionstart: () => {
    state.isComposing = true
    state.isSettling = false
    handlers.clearSyncTimer()
    handlers.clearSettleTimer()
  },
  compositionend: () => {
    state.isComposing = false
    state.isSettling = true
    handlers.clearSyncTimer()
    handlers.armSettleFallback()
  },
  focus: () => {
    if (!state.isComposing && !state.isSettling && !state.isImeKeyPending) handlers.sync()
  },
  blur: () => handlers.resetFlags(),
})

const createMirrorTimers = (state: MirrorState, scheduleSync: () => void) => {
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
  const armSettleFallback = () => {
    clearSettleTimer()
    settleTimer = window.setTimeout(() => {
      settleTimer = null
      state.isSettling = false
      state.isImeKeyPending = false
      state.isNativeInputPending = false
      scheduleSync()
    }, IME_SETTLE_FALLBACK_MS)
  }
  const deferSyncTimer = (callback: () => void) => {
    syncTimer = window.setTimeout(callback, 0)
  }
  const clear = () => {
    clearSyncTimer()
    clearSettleTimer()
  }
  return { clearSyncTimer, clearSettleTimer, armSettleFallback, deferSyncTimer, clear }
}

const createTextareaMirror = (textarea: HTMLTextAreaElement): TerminalImeContextHandle => {
  const state: MirrorState = {
    buffer: '',
    isComposing: false,
    isSettling: false,
    isImeKeyPending: false,
    isNativeInputPending: false,
  }
  let isDisposed = false
  const isBusy = () =>
    isDisposed ||
    state.isComposing ||
    state.isSettling ||
    state.isImeKeyPending ||
    state.isNativeInputPending

  const sync = () => {
    if (isBusy() || document.activeElement !== textarea) return
    writeTextareaContext(textarea, state.buffer)
  }
  let timers: ReturnType<typeof createMirrorTimers>
  const scheduleSync = () => {
    if (isBusy()) return
    timers.clearSyncTimer()
    timers.deferSyncTimer(sync)
  }
  timers = createMirrorTimers(state, scheduleSync)
  const resetFlags = () => {
    state.buffer = ''
    state.isComposing = false
    state.isSettling = false
    state.isImeKeyPending = false
    state.isNativeInputPending = false
    timers.clear()
  }
  const unbind = bindTextareaListeners(
    textarea,
    createMirrorListeners(state, { ...timers, sync, scheduleSync, resetFlags })
  )

  const onTerminalData = (data: string) => {
    if (isDisposed) return
    const next = advanceImeContext(state.buffer, data)
    if (next === null) return
    state.buffer = next
    if (state.isSettling || state.isImeKeyPending) {
      state.isSettling = false
      state.isImeKeyPending = false
      timers.clearSettleTimer()
    }
    if (!state.isComposing && !state.isNativeInputPending) {
      // Non-IME keystrokes have already been read by xterm; sync immediately so a fast following
      // IME punctuation key sees the updated surrounding context before its NSEvent reaches the IME.
      sync()
    }
    scheduleSync()
  }

  const reset = () => {
    resetFlags()
    if (!isDisposed && document.activeElement === textarea) {
      textarea.value = ''
      textarea.setSelectionRange(0, 0)
    }
  }

  const dispose = () => {
    isDisposed = true
    timers.clear()
    unbind()
  }

  return { onTerminalData, reset, dispose }
}

export const attachTerminalImeContext = (
  term: Terminal,
  enabled = true
): TerminalImeContextHandle | null => {
  // Only enable the helper-textarea context patch on macOS (NSTextInputClient);
  // mutating textarea value/selection around composition disrupts Windows 11 TSF IMEs.
  const textarea = enabled ? term.textarea : undefined
  if (!textarea) return null
  return createTextareaMirror(textarea)
}
