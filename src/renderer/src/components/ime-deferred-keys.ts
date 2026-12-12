import type { Terminal } from '@xterm/xterm'
import {
  deferredKeyIdentity,
  encodeDeferredKittyKey,
  shouldDeferKeyToBeforeInput,
} from './ime-kitty.ts'

interface PendingDirectInsert {
  identity: string
  code: string
  fallback: string
  shiftKey: boolean
  repeat: boolean
  done: boolean
}

interface ReleasedKey {
  key: string
  code: string
  shiftKey: boolean
}

interface DeferredKeyRouterOptions {
  term: Terminal
  getKittyFlags: () => number
  isDisposed: () => boolean
}

export interface TerminalImeContextHandle {
  handleKeyEvent: (event: KeyboardEvent) => boolean
  onTerminalData: (data: string) => void
  reset: () => void
  dispose: () => void
}

export const NOOP_IME_HANDLE: TerminalImeContextHandle = {
  handleKeyEvent: () => true,
  onTerminalData: () => undefined,
  reset: () => undefined,
  dispose: () => undefined,
}

export const createDeferredKeyRouter = ({
  term,
  getKittyFlags,
  isDisposed,
}: DeferredKeyRouterOptions) => {
  let timer: number | null = null
  let pending: PendingDirectInsert | null = null
  const releasedKeys = new Map<string, ReleasedKey>()

  const clearPending = () => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    pending = null
  }

  const commit = (insert: PendingDirectInsert, text: string) => {
    insert.done = true
    if (pending === insert) clearPending()
    releasedKeys.set(insert.identity, {
      key: text,
      code: insert.code,
      shiftKey: insert.shiftKey,
    })
    if (!text) return
    const encoded = encodeDeferredKittyKey(
      { key: text, code: insert.code, shiftKey: insert.shiftKey },
      getKittyFlags(),
      insert.repeat ? 2 : 1
    )
    term.input(encoded ?? text, true)
  }

  const onKeyDown = (event: KeyboardEvent): boolean => {
    if (!shouldDeferKeyToBeforeInput(event)) return true
    const insert: PendingDirectInsert = {
      identity: deferredKeyIdentity(event),
      code: event.code ?? '',
      fallback: event.key,
      shiftKey: Boolean(event.shiftKey),
      repeat: Boolean(event.repeat),
      done: false,
    }
    pending = insert
    if (timer !== null) window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      timer = null
      if (pending === insert) pending = null
      if (!insert.done && !isDisposed()) commit(insert, insert.fallback)
    }, 0)
    // Do not preventDefault: Blink must run the keydown default action to emit beforeinput.
    return false
  }

  const onKeyPress = (event: KeyboardEvent): boolean => {
    if (!pending) return true
    if (pending.fallback.length > 1 || event.charCode > 0xffff) {
      // xterm's _keyPress truncates charCode via String.fromCharCode (U+1F600 -> U+F600);
      // let beforeinput (or the 0ms fallback) emit the full code point instead.
      event.preventDefault()
      return false
    }
    // Skip xterm's raw _keyPress without canceling the event when charCode is set: Blink still
    // dispatches beforeinput, where we intercept once and encode per the active Kitty flags.
    if (!event.charCode) event.preventDefault()
    return false
  }

  const onKeyUp = (event: KeyboardEvent): boolean => {
    const identity = deferredKeyIdentity(event)
    if (pending && pending.identity === identity) commit(pending, pending.fallback)
    const released = releasedKeys.get(identity)
    if (!released) return true
    releasedKeys.delete(identity)
    const release = encodeDeferredKittyKey(
      { key: released.key, code: released.code, shiftKey: Boolean(event.shiftKey) },
      getKittyFlags(),
      3
    )
    if (release) term.input(release, true)
    return false
  }

  const handleKeyEvent = (event: KeyboardEvent): boolean => {
    if (isDisposed()) return true
    if (event.type === 'keydown') return onKeyDown(event)
    if (event.type === 'keypress') return onKeyPress(event)
    if (event.type === 'keyup') return onKeyUp(event)
    return true
  }

  const resolveBeforeInput = (event: Event, isComposing: boolean) => {
    const insert = pending
    if (!insert) return
    const inputEvent = event as InputEvent
    if (!isComposing && (!inputEvent.inputType || inputEvent.inputType === 'insertText')) {
      event.preventDefault()
      event.stopPropagation()
      commit(insert, inputEvent.data ?? insert.fallback)
    } else {
      insert.done = true
      clearPending()
    }
  }

  const clear = () => {
    clearPending()
    releasedKeys.clear()
  }

  return { handleKeyEvent, resolveBeforeInput, clearPending, clear }
}
