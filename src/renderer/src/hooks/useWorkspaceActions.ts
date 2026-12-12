import { useCallback, useMemo } from 'react'
import { formatErrorMessage, type useToast } from '@/ui'
import type { AgentNode, Project } from '../../../shared/types.ts'
import type { useSettingsView } from './useSettingsView.ts'
import type { WorkspaceDialogsState } from './useWorkspaceDialogs.ts'
import type { useWorkspaceSelection } from './useWorkspaceSelection.ts'

export const useWorkspaceActions = ({
  setSelectedProjectId,
  settings,
  dialogs,
  rootNode,
  startNode,
  toast,
}: {
  setSelectedProjectId: (projectId: string) => void
  settings: ReturnType<typeof useSettingsView>
  dialogs: WorkspaceDialogsState
  rootNode: ReturnType<typeof useWorkspaceSelection>['rootNode']
  startNode: (node: AgentNode) => Promise<void>
  toast: ReturnType<typeof useToast>
}) => {
  const { requestCloseSettings, openSettings, settingsOpen } = settings

  const reportError = useCallback((err: unknown) => toast.error(formatErrorMessage(err)), [toast])
  const closeSettings = useCallback(() => requestCloseSettings(), [requestCloseSettings])
  const openGeneralSettings = useCallback(() => openSettings('general'), [openSettings])
  const start = useCallback(
    (node: AgentNode) => {
      void startNode(node)
    },
    [startNode]
  )
  const selectProject = useCallback(
    (project: Project) => {
      const select = () => setSelectedProjectId(project.id)
      if (settingsOpen) requestCloseSettings(select)
      else select()
    },
    [settingsOpen, requestCloseSettings, setSelectedProjectId]
  )
  const recruitRoot = useCallback(() => {
    if (rootNode) dialogs.setRecruitParent(rootNode)
  }, [rootNode, dialogs])

  return useMemo(
    () => ({
      reportError,
      closeSettings,
      openGeneralSettings,
      startNode: start,
      selectProject,
      recruitRoot,
    }),
    [reportError, closeSettings, openGeneralSettings, start, selectProject, recruitRoot]
  )
}
