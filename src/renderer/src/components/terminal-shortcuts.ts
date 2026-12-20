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

export const resetKittyKeyboardState = (kittyState: KittyKeyboardState) => {
  kittyState.flags = 0
  kittyState.mainFlags = 0
  kittyState.altFlags = 0
  kittyState.mainStack.length = 0
  kittyState.altStack.length = 0
}

export const swapKittyKeyboardBuffer = (
  kittyState: KittyKeyboardState,
  toAltBuffer: boolean,
  currentAltActive?: boolean
) => {
  if (currentAltActive !== undefined && currentAltActive === toAltBuffer) return
  if (toAltBuffer) {
    kittyState.mainFlags = kittyState.flags
    kittyState.flags = kittyState.altFlags
  } else {
    kittyState.altFlags = kittyState.flags
    kittyState.flags = kittyState.mainFlags
  }
}

export const isKittyKeyboardActive = (kittyFlags: number): boolean => kittyFlags > 0

export const applyKittyKeyboardPush = (
  kittyState: KittyKeyboardState,
  flags: number,
  isAltBuffer: boolean
) => {
  const stack = isAltBuffer ? kittyState.altStack : kittyState.mainStack
  if (stack.length >= KITTY_STACK_LIMIT) stack.shift()
  stack.push(kittyState.flags)
  kittyState.flags = flags || 0
}

export const applyKittyKeyboardPop = (
  kittyState: KittyKeyboardState,
  count: number,
  isAltBuffer: boolean
) => {
  const stack = isAltBuffer ? kittyState.altStack : kittyState.mainStack
  const pops = Math.max(1, count || 1)
  for (let i = 0; i < pops; i += 1) {
    if (stack.length === 0) {
      kittyState.flags = 0
      break
    }
    kittyState.flags = stack.pop() ?? 0
  }
}

const sanitizeKittyFlags = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) & 0x1f : 0

const sanitizeKittyStack = (value: unknown): number[] =>
  Array.isArray(value) ? value.slice(-KITTY_STACK_LIMIT).map(sanitizeKittyFlags) : []

export const restoreKittyKeyboardState = (
  kittyState: KittyKeyboardState,
  kittySnapshot: TerminalKittyState
): void => {
  kittyState.mainFlags = sanitizeKittyFlags(kittySnapshot.main_flags)
  kittyState.mainStack = sanitizeKittyStack(kittySnapshot.main_stack)
  kittyState.altFlags = sanitizeKittyFlags(kittySnapshot.alt_flags)
  kittyState.altStack = sanitizeKittyStack(kittySnapshot.alt_stack)
  kittyState.flags = kittySnapshot.alt_active ? kittyState.altFlags : kittyState.mainFlags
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

export const applyKittyKeyboardSet = (
  kittyState: KittyKeyboardState,
  flags: number,
  setMode: number
) => {
  const value = flags || 0
  if (setMode === 2) {
    kittyState.flags |= value
  } else if (setMode === 3) {
    kittyState.flags &= ~value
  } else {
    kittyState.flags = value
  }
}

const isLetterKey = (event: TerminalKeyEventLike, letter: string): boolean => {
  if (event.key.length === 1) return event.key.toLowerCase() === letter
  if (!event.key || event.key === 'Unidentified') {
    return event.code === `Key${letter.toUpperCase()}`
  }
  return false
}

const hasOnlyModifiers = (
  event: TerminalKeyEventLike,
  modifiers: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean }
): boolean =>
  event.ctrlKey === Boolean(modifiers.ctrl) &&
  event.shiftKey === Boolean(modifiers.shift) &&
  event.altKey === Boolean(modifiers.alt) &&
  event.metaKey === Boolean(modifiers.meta)

const MAC_META_SEND_KEYS = new Map<string, string>([
  ['ArrowLeft', '\u0001'],
  ['ArrowRight', '\u0005'],
  ['Backspace', '\u0015'],
])

const MAC_ALT_SEND_KEYS = new Map<string, string>([
  ['ArrowLeft', '\u001bb'],
  ['ArrowRight', '\u001bf'],
  ['Backspace', '\u001b\u007f'],
])

const sendMappedKey = (map: Map<string, string>, key: string): TerminalShortcutAction | null => {
  const data = map.get(key)
  return data ? { type: 'send', data } : null
}

const resolveMacMetaShortcut = (
  event: TerminalKeyEventLike,
  hasSelection: boolean,
  isKittyActive: boolean
): TerminalShortcutAction | null => {
  if (!hasOnlyModifiers(event, { meta: true })) return null
  if (isLetterKey(event, 'c')) return hasSelection ? { type: 'copy' } : { type: 'ignore' }
  if (isLetterKey(event, 'v')) return { type: 'paste' }
  if (isLetterKey(event, 'k')) {
    // Legacy Ctrl+L (\x0c) clears the Claude input draft; modifyOtherKeys Super+k maps to
    // Claude's clearScreen even when Kitty negotiation was unavailable (e.g. inside tmux).
    return { type: 'send', data: isKittyActive ? '\u001b[107;9u' : '\u001b[27;9;107~' }
  }
  return sendMappedKey(MAC_META_SEND_KEYS, event.key)
}

const resolveMacAltShortcut = (
  event: TerminalKeyEventLike,
  isKittyActive: boolean
): TerminalShortcutAction | null => {
  if (isKittyActive || !hasOnlyModifiers(event, { alt: true })) return null
  return sendMappedKey(MAC_ALT_SEND_KEYS, event.key)
}

const resolvePcCtrlShiftShortcut = (event: TerminalKeyEventLike): TerminalShortcutAction | null => {
  if (!hasOnlyModifiers(event, { ctrl: true, shift: true })) return null
  if (isLetterKey(event, 'c')) return { type: 'copy' }
  if (isLetterKey(event, 'v')) return { type: 'paste' }
  return null
}

const resolvePcCtrlShortcut = (
  event: TerminalKeyEventLike,
  hasSelection: boolean,
  isKittyActive: boolean
): TerminalShortcutAction | null => {
  if (!hasOnlyModifiers(event, { ctrl: true })) return null
  if (event.key === 'Insert') return { type: 'copy' }
  if (isLetterKey(event, 'c')) {
    return hasSelection ? { type: 'copy' } : { type: 'passthrough' }
  }
  if (isLetterKey(event, 'v')) {
    return {
      type: 'paste-or-ctrl-v',
      fallbackData: isKittyActive ? '\u001b[118;5u' : '\u0016',
    }
  }
  return null
}

const resolvePcShortcut = (
  event: TerminalKeyEventLike,
  hasSelection: boolean,
  isKittyActive: boolean
): TerminalShortcutAction | null => {
  const chord =
    resolvePcCtrlShiftShortcut(event) ?? resolvePcCtrlShortcut(event, hasSelection, isKittyActive)
  if (chord) return chord
  if (hasOnlyModifiers(event, { shift: true }) && event.key === 'Insert') {
    return { type: 'paste' }
  }
  return null
}

const resolveShiftEnterShortcut = (
  event: TerminalKeyEventLike,
  isKittyActive: boolean
): TerminalShortcutAction | null => {
  if (event.key === 'Enter' && !isKittyActive && hasOnlyModifiers(event, { shift: true })) {
    return { type: 'send', data: '\u001b\r' }
  }
  return null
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
  const isKittyActive = isKittyKeyboardActive(kittyFlags)
  const platformAction =
    platform === 'darwin'
      ? (resolveMacMetaShortcut(event, hasSelection, isKittyActive) ??
        resolveMacAltShortcut(event, isKittyActive))
      : resolvePcShortcut(event, hasSelection, isKittyActive)

  return (
    platformAction ?? resolveShiftEnterShortcut(event, isKittyActive) ?? { type: 'passthrough' }
  )
}

export interface HandledShortcutTracker {
  handledKeys: Set<string>
  pressedKeys: Set<string>
}

export const createHandledShortcutTracker = (): HandledShortcutTracker => ({
  handledKeys: new Set(),
  pressedKeys: new Set(),
})

export const resetHandledShortcutTracker = (tracker: HandledShortcutTracker) => {
  tracker.handledKeys.clear()
  tracker.pressedKeys.clear()
}

// Kitty keyboard protocol flag 2 ("report event types") makes xterm emit `:3u` releases on keyup.
export const KITTY_REPORT_EVENT_TYPES_FLAG = 2

// xterm's Linkifier activates links on any mouse button; only primary-button clicks may open URLs.
export const shouldActivateTerminalLink = (event: { button: number }): boolean => event.button === 0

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

const COMPOSITION_MODIFIER_KEYCODES = new Set([16, 17, 18, 20])

export const trackTerminalKeydown = (
  event: Pick<TerminalKeyEventLike, 'type' | 'key' | 'code' | 'keyCode' | 'isComposing'>,
  tracker: HandledShortcutTracker
): void => {
  if (event.type !== 'keydown') return
  const identity = shortcutKeyIdentity(event)
  // A fresh keydown supersedes any stale handled entry whose keyup was lost (e.g. menu tracking).
  tracker.handledKeys.delete(identity)
  // xterm's CompositionHelper drops 229 (and Shift/Ctrl/Alt/CapsLock while composing) before sending.
  if (event.keyCode === 229) return
  if (event.isComposing && COMPOSITION_MODIFIER_KEYCODES.has(event.keyCode ?? 0)) return
  tracker.pressedKeys.add(identity)
}

export const shouldSuppressFollowUpKeyEvent = (
  event: Pick<TerminalKeyEventLike, 'type' | 'key' | 'code' | 'keyCode'>,
  tracker: HandledShortcutTracker
): boolean => {
  if (event.type !== 'keypress' && event.type !== 'keyup') return false
  const identity = shortcutKeyIdentity(event)
  if (!tracker.handledKeys.has(identity)) return false
  if (event.type === 'keyup') {
    tracker.handledKeys.delete(identity)
    tracker.pressedKeys.delete(identity)
  }
  return true
}

// When the macOS Edit menu consumes Cmd+V/Cmd+C keydown, JS only receives the keyup; under Kitty
// flag 2 (e.g. Kimi fullscreen flags=7) xterm would emit an orphan `:3u` release for a key whose
// keydown never reached this handler. Blur resets `pressedKeys`, so stale holds never leak.
export const shouldSuppressUnpairedKittyKeyup = (
  event: Pick<TerminalKeyEventLike, 'type' | 'key' | 'code' | 'keyCode'>,
  tracker: HandledShortcutTracker,
  kittyFlags: number
): boolean => {
  if (event.type !== 'keyup') return false
  const wasPressed = tracker.pressedKeys.delete(shortcutKeyIdentity(event))
  return !wasPressed && (kittyFlags & KITTY_REPORT_EVENT_TYPES_FLAG) !== 0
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
