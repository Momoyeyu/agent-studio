import type { Terminal } from '@xterm/xterm'
import { advanceImeContext, getTextareaContextValue } from './ime-caret-context.ts'
import {
  createDeferredKeyRouter,
  NOOP_IME_HANDLE,
  type TerminalImeContextHandle,
} from './ime-deferred-keys.ts'

export type { TerminalImeContextHandle } from './ime-deferred-keys.ts'

export interface TerminalImeContextOptions {
  deferredKeys?: boolean
}

const IME_SETTLE_FALLBACK_MS = 60

// WKWebView can deliver `input` before `keydown` (and two-step composition commits), so Blink's
// deferred keydown/beforeinput router would double-send there; only the textarea mirror stays on.
const NOOP_DEFERRED_KEYS = {
  handleKeyEvent: () => true,
  resolveBeforeInput: () => undefined,
  clearPending: () => undefined,
  clear: () => undefined,
}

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

interface TextareaMirrorOptions {
  isDisposed: () => boolean
  resolveBeforeInput: (event: Event, isComposing: boolean) => void
  onCompositionStart: () => void
  onBlur: () => void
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
  handlers: MirrorHandlers,
  options: Pick<TextareaMirrorOptions, 'resolveBeforeInput' | 'onCompositionStart' | 'onBlur'>
): TextareaListeners => ({
  keydown: (event) => {
    const e = event as KeyboardEvent
    if (e.isComposing || e.keyCode === 229) {
      state.isImeKeyPending = true
      handlers.clearSyncTimer()
      handlers.armSettleFallback()
    }
  },
  // Defer textarea writes until Blink finishes applying insertText / insertCompositionText.
  beforeinput: (event) => {
    state.isNativeInputPending = true
    handlers.clearSyncTimer()
    options.resolveBeforeInput(event, state.isComposing)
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
    options.onCompositionStart()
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
  blur: () => {
    options.onBlur()
    handlers.resetFlags()
  },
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

const createTextareaMirror = (textarea: HTMLTextAreaElement, options: TextareaMirrorOptions) => {
  const state: MirrorState = {
    buffer: '',
    isComposing: false,
    isSettling: false,
    isImeKeyPending: false,
    isNativeInputPending: false,
  }
  const isBusy = () =>
    options.isDisposed() ||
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
    createMirrorListeners(state, { ...timers, sync, scheduleSync, resetFlags }, options)
  )

  const onTerminalData = (data: string) => {
    if (options.isDisposed()) return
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
    if (!options.isDisposed() && document.activeElement === textarea) {
      textarea.value = ''
      textarea.setSelectionRange(0, 0)
    }
  }

  const dispose = () => {
    timers.clear()
    unbind()
  }

  return { onTerminalData, reset, dispose }
}

export const attachTerminalImeContext = (
  term: Terminal,
  enabled = true,
  getKittyFlags: () => number = () => 0,
  options: TerminalImeContextOptions = {}
): TerminalImeContextHandle => {
  // Only enable the helper-textarea context patch on macOS (NSTextInputClient);
  // mutating textarea value/selection around composition disrupts Windows 11 TSF IMEs.
  const textarea = enabled ? term.textarea : undefined
  if (!textarea) return NOOP_IME_HANDLE

  let isDisposed = false
  const isDisposedRef = () => isDisposed
  const keys =
    options.deferredKeys === false
      ? NOOP_DEFERRED_KEYS
      : createDeferredKeyRouter({ term, getKittyFlags, isDisposed: isDisposedRef })
  const mirror = createTextareaMirror(textarea, {
    isDisposed: isDisposedRef,
    resolveBeforeInput: keys.resolveBeforeInput,
    onCompositionStart: keys.clearPending,
    onBlur: keys.clear,
  })

  return {
    handleKeyEvent: keys.handleKeyEvent,
    onTerminalData: mirror.onTerminalData,
    reset: () => {
      keys.clear()
      mirror.reset()
    },
    dispose: () => {
      isDisposed = true
      keys.clear()
      mirror.dispose()
    },
  }
}
