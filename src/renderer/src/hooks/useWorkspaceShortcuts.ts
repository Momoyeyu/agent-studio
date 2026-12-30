import { useEffect } from 'react'
import { api } from '../api.ts'
import { hasOpenChatOverlay } from '../components/chat/composer-action.ts'
import { toggleVoiceSession } from '../components/chat/use-voice-input.ts'
import {
  isEditableOrTerminalTarget,
  resolveWorkspaceShortcut,
} from '../components/workspace-shortcuts.ts'

export const useWorkspaceShortcuts = ({
  hasTask,
  voiceNodeId,
  onToggleSidebar,
  onToggleReports,
  onSearchAgents,
}: {
  hasTask: boolean
  voiceNodeId: string | null
  onToggleSidebar: () => void
  onToggleReports: () => void
  onSearchAgents: () => void
}) => {
  useEffect(() => {
    const platform = api.platform
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (!event.metaKey && !event.ctrlKey && event.key !== '/')) return
      const action = resolveWorkspaceShortcut(event, {
        platform,
        chatActive: Boolean(voiceNodeId),
        get targetEditable() {
          return isEditableOrTerminalTarget(event.target)
        },
        get overlayOpen() {
          return hasOpenChatOverlay(document)
        },
      })
      if (!action) return
      if (action === 'toggle-reports' && !hasTask) return
      if (action === 'toggle-voice-input' && (!voiceNodeId || !toggleVoiceSession(voiceNodeId)))
        return
      event.preventDefault()
      event.stopPropagation()
      if (action === 'toggle-sidebar') onToggleSidebar()
      else if (action === 'toggle-reports') onToggleReports()
      else if (action === 'search-agents') onSearchAgents()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [hasTask, voiceNodeId, onToggleSidebar, onToggleReports, onSearchAgents])
}
