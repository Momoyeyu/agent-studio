export type WorkspaceShortcut =
  | 'toggle-sidebar'
  | 'toggle-reports'
  | 'search-agents'
  | 'toggle-voice-input'

export interface WorkspaceShortcutKeyEvent {
  key: string
  code?: string
  keyCode?: number
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  repeat?: boolean
  type?: string
}

export interface WorkspaceShortcutOptions {
  platform: string
  targetEditable: boolean
  /** Chat view owns the voice shortcut; omitted elsewhere so global listeners ignore it. */
  chatActive?: boolean
  /** Open dialogs, menus, mention popup, or overlays keep the shortcut inert. */
  overlayOpen?: boolean
}

interface TargetLike {
  tagName?: string
  isContentEditable?: boolean
  getAttribute?: (name: string) => string | null
  closest?: (selector: string) => unknown
  parentElement?: TargetLike | null
}

const isSingleKey = (event: WorkspaceShortcutKeyEvent, key: string, code?: string): boolean => {
  if (event.key.length === 1) return event.key.toLowerCase() === key
  if (code && (!event.key || event.key === 'Unidentified')) return event.code === code
  return false
}

export const isEditableOrTerminalTarget = (target: unknown): boolean => {
  let el = typeof target === 'object' && target !== null ? (target as TargetLike) : null
  while (el) {
    const tag = el.tagName?.toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    if (el.isContentEditable) return true
    const editable = el.getAttribute?.('contenteditable')
    if (editable === '' || editable === 'true') return true
    if (el.closest?.('.xterm, [role="dialog"], [role="menu"]')) return true
    el = el.parentElement ?? null
  }
  return false
}

// Strict modifier checks: bare Ctrl+F / Cmd+F / Ctrl+B / Ctrl+[ / Ctrl+\ / Ctrl+R must pass
// straight through to the terminal (readline / TUI control keys).
export const resolveWorkspaceShortcut = (
  event: WorkspaceShortcutKeyEvent,
  options: WorkspaceShortcutOptions
): WorkspaceShortcut | null => {
  if (event.type && event.type !== 'keydown') return null
  if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return null

  const isMac = options.platform === 'darwin'
  const primary = isMac ? event.metaKey : event.ctrlKey
  const secondary = isMac ? event.ctrlKey : event.metaKey
  const wantShift = !isMac

  if (primary && !secondary && !event.altKey && event.shiftKey === wantShift) {
    if (isSingleKey(event, 'b', 'KeyB')) return 'toggle-sidebar'
    if (event.key === '.' || event.code === 'Period') return 'toggle-reports'
  }

  if (primary && !secondary && !event.altKey && event.shiftKey) {
    if (isSingleKey(event, 'f', 'KeyF')) return 'search-agents'
    // Bare Cmd+M is the native macOS minimize item, so dictation always requires Shift.
    const wantsVoice = options.chatActive && !options.overlayOpen && !event.repeat
    if (wantsVoice && isSingleKey(event, 'm', 'KeyM')) return 'toggle-voice-input'
  }

  if (
    event.key === '/' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !options.targetEditable
  ) {
    return 'search-agents'
  }

  return null
}

export const voiceInputShortcutLabel = (platform?: string): string =>
  platform === 'darwin' ? '⌘⇧M' : 'Ctrl+Shift+M'

export const shouldRestoreReportsOverlayOnEscape = (
  event: Pick<WorkspaceShortcutKeyEvent, 'key' | 'isComposing' | 'keyCode'>,
  target: unknown
): boolean => {
  if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return false
  return !isEditableOrTerminalTarget(target)
}
