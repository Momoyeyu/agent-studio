import type { TerminalKittyState } from '../../../shared/types.ts'

export interface TerminalKeyEventLike {
  key: string
  code?: string
  keyCode?: number
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
  isComposing?: boolean
  type?: string
}

export interface TerminalShortcutContext {
  platform: string
  hasSelection: boolean
  kittyFlags: number
}

export type TerminalShortcutAction =
  | { type: 'passthrough' }
  | { type: 'ignore' }
  | { type: 'copy' }
  | { type: 'paste' }
  | { type: 'paste-or-ctrl-v'; fallbackData: string }
  | { type: 'send'; data: string }

export interface KittyKeyboardState {
  flags: number
  mainFlags: number
  altFlags: number
  mainStack: number[]
  altStack: number[]
}

const KITTY_STACK_LIMIT = 16

export const createKittyKeyboardState = (): KittyKeyboardState => ({
  flags: 0,
  mainFlags: 0,
  altFlags: 0,
  mainStack: [],
  altStack: [],
})

export const resetKittyKeyboardState = (state: KittyKeyboardState) => {
  state.flags = 0
  state.mainFlags = 0
  state.altFlags = 0
  state.mainStack.length = 0
  state.altStack.length = 0
}

export const swapKittyKeyboardBuffer = (
  state: KittyKeyboardState,
  toAltBuffer: boolean,
  currentAltActive?: boolean
) => {
  if (currentAltActive !== undefined && currentAltActive === toAltBuffer) return
  if (toAltBuffer) {
    state.mainFlags = state.flags
    state.flags = state.altFlags
  } else {
    state.altFlags = state.flags
    state.flags = state.mainFlags
  }
}

export const isKittyKeyboardActive = (kittyFlags: number): boolean => kittyFlags > 0

export const applyKittyKeyboardPush = (
  state: KittyKeyboardState,
  flags: number,
  isAltBuffer: boolean
) => {
  const stack = isAltBuffer ? state.altStack : state.mainStack
  if (stack.length >= KITTY_STACK_LIMIT) stack.shift()
  stack.push(state.flags)
  state.flags = flags || 0
}

export const applyKittyKeyboardPop = (
  state: KittyKeyboardState,
  count: number,
  isAltBuffer: boolean
) => {
  const stack = isAltBuffer ? state.altStack : state.mainStack
  const pops = Math.max(1, count || 1)
  for (let i = 0; i < pops; i += 1) {
    if (stack.length === 0) {
      state.flags = 0
      break
    }
    state.flags = stack.pop() ?? 0
  }
}

const sanitizeKittyFlags = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) & 0x1f : 0

const sanitizeKittyStack = (value: unknown): number[] =>
  Array.isArray(value) ? value.slice(-KITTY_STACK_LIMIT).map(sanitizeKittyFlags) : []

export const restoreKittyKeyboardState = (
  state: KittyKeyboardState,
  snapshot: TerminalKittyState
): void => {
  state.mainFlags = sanitizeKittyFlags(snapshot.main_flags)
  state.mainStack = sanitizeKittyStack(snapshot.main_stack)
  state.altFlags = sanitizeKittyFlags(snapshot.alt_flags)
  state.altStack = sanitizeKittyStack(snapshot.alt_stack)
  state.flags = snapshot.alt_active ? state.altFlags : state.mainFlags
}

// Rebuild both the active flags and the push-stack for whichever buffer xterm currently has
// active: set stack[0], push stack[1..n-1], then push `flags` so the last push leaves `flags`
// active while restoring the exact stack underneath it.
export const buildKittyBufferRestoreSeq = (flags: number, stack: readonly number[]): string => {
  const safeFlags = sanitizeKittyFlags(flags)
  const safeStack = sanitizeKittyStack(stack)
  if (safeStack.length === 0) {
    return `\u001b[=${safeFlags};1u`
  }
  let seq = `\u001b[=${safeStack[0]};1u`
  for (let i = 1; i < safeStack.length; i += 1) {
    seq += `\u001b[>${safeStack[i]}u`
  }
  return `${seq}\u001b[>${safeFlags}u`
}

export const applyKittyKeyboardSet = (state: KittyKeyboardState, flags: number, mode: number) => {
  const value = flags || 0
  if (mode === 2) {
    state.flags |= value
  } else if (mode === 3) {
    state.flags &= ~value
  } else {
    state.flags = value
  }
}

const isLetterKey = (event: TerminalKeyEventLike, letter: string): boolean => {
  if (event.key.length === 1) return event.key.toLowerCase() === letter
  if (!event.key || event.key === 'Unidentified') {
    return event.code === `Key${letter.toUpperCase()}`
  }
  return false
}

export const resolveTerminalShortcut = (
  event: TerminalKeyEventLike,
  context: TerminalShortcutContext
): TerminalShortcutAction => {
  if (event.isComposing || event.keyCode === 229 || event.key === 'Process') {
    return { type: 'passthrough' }
  }
  if (event.type && event.type !== 'keydown') {
    return { type: 'passthrough' }
  }

  const { platform, hasSelection, kittyFlags } = context
  const kittyActive = isKittyKeyboardActive(kittyFlags)
  const { ctrlKey, shiftKey, altKey, metaKey, key } = event

  if (platform === 'darwin') {
    if (metaKey && !ctrlKey && !altKey && !shiftKey) {
      if (isLetterKey(event, 'c')) {
        return hasSelection ? { type: 'copy' } : { type: 'ignore' }
      }
      if (isLetterKey(event, 'v')) {
        return { type: 'paste' }
      }
      if (isLetterKey(event, 'k')) {
        // Legacy Ctrl+L (\x0c) clears the Claude input draft; modifyOtherKeys Super+k maps to
        // Claude's clearScreen even when Kitty negotiation was unavailable (e.g. inside tmux).
        return { type: 'send', data: kittyActive ? '\u001b[107;9u' : '\u001b[27;9;107~' }
      }
      if (key === 'ArrowLeft') return { type: 'send', data: '\u0001' }
      if (key === 'ArrowRight') return { type: 'send', data: '\u0005' }
      if (key === 'Backspace') return { type: 'send', data: '\u0015' }
    }
    if (altKey && !metaKey && !ctrlKey && !shiftKey && !kittyActive) {
      if (key === 'ArrowLeft') return { type: 'send', data: '\u001bb' }
      if (key === 'ArrowRight') return { type: 'send', data: '\u001bf' }
      if (key === 'Backspace') return { type: 'send', data: '\u001b\u007f' }
    }
  } else {
    if (ctrlKey && shiftKey && !altKey && !metaKey) {
      if (isLetterKey(event, 'c')) return { type: 'copy' }
      if (isLetterKey(event, 'v')) return { type: 'paste' }
    }
    if (ctrlKey && !shiftKey && !altKey && !metaKey) {
      if (key === 'Insert') return { type: 'copy' }
      if (isLetterKey(event, 'c')) {
        return hasSelection ? { type: 'copy' } : { type: 'passthrough' }
      }
      if (isLetterKey(event, 'v')) {
        return {
          type: 'paste-or-ctrl-v',
          fallbackData: kittyActive ? '\u001b[118;5u' : '\u0016',
        }
      }
    }
    if (!ctrlKey && shiftKey && !altKey && !metaKey && key === 'Insert') {
      return { type: 'paste' }
    }
  }

  if (key === 'Enter' && shiftKey && !ctrlKey && !altKey && !metaKey && !kittyActive) {
    return { type: 'send', data: '\u001b\r' }
  }

  return { type: 'passthrough' }
}

export interface HandledShortcutTracker {
  handledKeys: Set<string>
}

export const createHandledShortcutTracker = (): HandledShortcutTracker => ({
  handledKeys: new Set(),
})

export const resetHandledShortcutTracker = (tracker: HandledShortcutTracker) => {
  tracker.handledKeys.clear()
}

const shortcutKeyIdentity = (
  event: Pick<TerminalKeyEventLike, 'key' | 'code' | 'keyCode'>
): string => {
  if (event.code) return `code:${event.code}`
  if (event.key && event.key !== 'Unidentified') return `key:${event.key.toLowerCase()}`
  return `keyCode:${event.keyCode ?? 0}`
}

// Track keydowns consumed by Studio so the matching keypress/keyup never reaches xterm —
// otherwise Kitty flags=7 would emit orphan `:3u` release events (or duplicate keypress input)
// even after modifiers were released out of order or the selection was cleared by copy.
export const markShortcutKeyHandled = (
  event: Pick<TerminalKeyEventLike, 'key' | 'code' | 'keyCode'>,
  tracker: HandledShortcutTracker
): void => {
  tracker.handledKeys.add(shortcutKeyIdentity(event))
}

export const shouldSuppressFollowUpKeyEvent = (
  event: Pick<TerminalKeyEventLike, 'type' | 'key' | 'code' | 'keyCode'>,
  tracker: HandledShortcutTracker
): boolean => {
  if (event.type !== 'keypress' && event.type !== 'keyup') return false
  const identity = shortcutKeyIdentity(event)
  if (!tracker.handledKeys.has(identity)) return false
  if (event.type === 'keyup') tracker.handledKeys.delete(identity)
  return true
}

const LINK_NUL = '\u0000'
const LINK_US = '\u001f'
const LINK_DEL = '\u007f'
const LINK_BACKTICK = '`'
// Exclude CJK scripts, fullwidth forms, and curly quotes so Chinese/Japanese/Korean prose and
// punctuation (e.g. `详见https://a.com，下一步`) never bleed into the matched URL.
const LINK_NON_URL_CHARS = `${LINK_NUL}-${LINK_US}${LINK_DEL}　-〿㐀-䶿一-鿿豈-﫿぀-ヿ가-힯＀-￯‘-‟`
const LINK_INNER_CHAR = `[^\\s"'<>()${LINK_BACKTICK}{}|\\\\^${LINK_NON_URL_CHARS}]`
const LINK_FINAL_CHAR = `[^\\s"':,.!?;{}\\[\\]${LINK_BACKTICK}|\\\\^~<>()${LINK_NON_URL_CHARS}]`

// Matches http(s):// and file:// URLs, keeping balanced parentheses inside paths (Wikipedia-style)
// while leaving enclosing `(...)`, `[...]`, and trailing ASCII/CJK punctuation outside the match.
export const TERMINAL_LINK_URL_RE = new RegExp(
  `(?:https?|file):\\/\\/(?:${LINK_INNER_CHAR}|\\(${LINK_INNER_CHAR}*\\))*(?:${LINK_FINAL_CHAR}|\\(${LINK_INNER_CHAR}*\\))`,
  'giu'
)

export interface TerminalMouseBypassContext {
  platform: string
  hoveringLink: boolean
  mouseTrackingActive: boolean
}

// Linkifier listens on `.xterm-screen` before MouseService on `.xterm`. Stopping a primary-button
// mousedown on `.xterm-screen` while a link is hovered lets Linkifier still activate the link on
// mouseup, but prevents SGR mouse clicks from leaking into alt-screen TUIs (Codex/Kimi/etc.).
export const shouldSuppressTerminalMouseReport = (
  event: Pick<TerminalKeyEventLike, 'altKey' | 'shiftKey'> & { button: number },
  context: TerminalMouseBypassContext
): boolean => {
  if (event.button !== 0 || !context.hoveringLink || !context.mouseTrackingActive) return false
  const forcesSelection = context.platform === 'darwin' ? event.altKey : event.shiftKey
  return !forcesSelection
}
