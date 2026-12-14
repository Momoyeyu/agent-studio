import { useEffect } from 'react'
import { api } from '../api.ts'
import {
  isEditableOrTerminalTarget,
  resolveWorkspaceShortcut,
} from '../components/workspace-shortcuts.ts'

export const useWorkspaceShortcuts = ({
  hasTask,
  onToggleSidebar,
  onToggleReports,
  onSearchAgents,
}: {
  hasTask: boolean
  onToggleSidebar: () => void
  onToggleReports: () => void
  onSearchAgents: () => void
}) => {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = resolveWorkspaceShortcut(event, {
        platform: api.platform,
        targetEditable: isEditableOrTerminalTarget(event.target),
      })
      if (!action) return
      if (action === 'toggle-reports' && !hasTask) return
      event.preventDefault()
      event.stopPropagation()
      if (action === 'toggle-sidebar') onToggleSidebar()
      else if (action === 'toggle-reports') onToggleReports()
      else onSearchAgents()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [hasTask, onToggleSidebar, onToggleReports, onSearchAgents])
}
