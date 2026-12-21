import { useCallback, useMemo } from 'react'
import type { useToast } from '@/ui'
import type { Project } from '../../../shared/types.ts'
import { reportLaunchError } from '../components/PresetInstallHint.tsx'
import type { useSettingsView } from './useSettingsView.ts'
import type { WorkspaceDialogsState } from './useWorkspaceDialogs.ts'
import type { useWorkspaceSelection } from './useWorkspaceSelection.ts'

export const useWorkspaceActions = ({
  setSelectedProjectId,
  settings,
  dialogs,
  rootNode,
  toast,
}: {
  setSelectedProjectId: (projectId: string | null) => void
  settings: ReturnType<typeof useSettingsView>
  dialogs: WorkspaceDialogsState
  rootNode: ReturnType<typeof useWorkspaceSelection>['rootNode']
  toast: ReturnType<typeof useToast>
}) => {
  const { requestCloseSettings, openSettings, settingsOpen } = settings

  const reportError = useCallback((err: unknown) => reportLaunchError(toast, err), [toast])
  const closeSettings = useCallback(() => requestCloseSettings(), [requestCloseSettings])
  const openGeneralSettings = useCallback(() => openSettings('general'), [openSettings])
  const openPresetSettings = useCallback(() => openSettings('presets'), [openSettings])
  const selectProject = useCallback(
    (project: Project | null) => {
      const select = () => setSelectedProjectId(project?.id ?? null)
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
      openPresetSettings,
      selectProject,
      recruitRoot,
    }),
    [
      reportError,
      closeSettings,
      openGeneralSettings,
      openPresetSettings,
      selectProject,
      recruitRoot,
    ]
  )
}
