export interface RefreshShortcutEvent {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}

/**
 * Production refresh guard (T0 §2.10): blocks `Cmd+R`, `Cmd+Shift+R`, and `Ctrl+Shift+R` while
 * preserving plain `Ctrl+R` (terminal reverse-i-search). Dev mode (`import.meta.env.DEV`) is exempt.
 */
export const shouldBlockRefreshShortcut = (
  event: RefreshShortcutEvent,
  options: { isDev: boolean }
): boolean => {
  if (options.isDev || event.altKey) return false
  const key = event.key.toLowerCase()
  if (key !== 'r') return false
  if (event.metaKey && !event.ctrlKey) return true
  return event.ctrlKey && !event.metaKey && event.shiftKey
}

export const installProductionRefreshGuard = (
  target: Pick<Window, 'addEventListener' | 'removeEventListener'>,
  options: { isDev: boolean }
): (() => void) => {
  if (options.isDev) return () => undefined
  const onKeyDown = (event: KeyboardEvent) => {
    if (!shouldBlockRefreshShortcut(event, options)) return
    event.preventDefault()
    event.stopPropagation()
  }
  target.addEventListener('keydown', onKeyDown, true)
  return () => target.removeEventListener('keydown', onKeyDown, true)
}
