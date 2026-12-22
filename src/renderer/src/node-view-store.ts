import { useCallback, useEffect } from 'react'
import type { NodeViewKind } from '../../shared/diff-types.ts'
import { updateUiSettings, useUiSettings } from './ui-settings-store.ts'
import { requestNodeViewFocus } from './view-focus.ts'

export const nextNodeView = (current: NodeViewKind): NodeViewKind =>
  current === 'chat' ? 'terminal' : 'chat'

export const nodeViewShortcutLabel = (platform: string): string =>
  platform === 'darwin' ? '⌘⇧J' : 'Ctrl+Shift+J'

export const isViewToggleShortcut = (event: {
  key: string
  code: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}): boolean => {
  if (!event.shiftKey || event.altKey || (!event.metaKey && !event.ctrlKey)) return false
  return event.code === 'KeyJ' || event.key.toLowerCase() === 'j'
}

/** Shows the terminal view and asks it to take focus, e.g. to answer a CLI picker there. */
export const showTerminalView = (): void => {
  void updateUiSettings({ default_node_view: 'terminal' }).catch(() => undefined)
  requestNodeViewFocus('terminal')
}

export const useNodeView = () => {
  const { uiSettings, uiSettingsLoaded } = useUiSettings()
  const view = uiSettings.default_node_view
  const setView = useCallback(
    (next: NodeViewKind) => updateUiSettings({ default_node_view: next }),
    []
  )
  const toggleView = useCallback(() => {
    const next = nextNodeView(view)
    void setView(next).catch(() => undefined)
    requestNodeViewFocus(next)
  }, [setView, view])
  return { view, setView, toggleView, loaded: uiSettingsLoaded }
}

export const useNodeViewShortcut = (enabled: boolean, toggleView: () => void): void => {
  useEffect(() => {
    if (!enabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isViewToggleShortcut(event)) return
      event.preventDefault()
      event.stopPropagation()
      toggleView()
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true })
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true })
    }
  }, [enabled, toggleView])
}
