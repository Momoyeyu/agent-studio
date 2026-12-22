import { useCallback, useMemo } from 'react'
import type { useToast } from '@/ui'
import type { Project, Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { reportLaunchError } from '../components/PresetInstallHint.tsx'
import type { useSettingsView } from './useSettingsView.ts'
import type { WorkspaceDialogsState } from './useWorkspaceDialogs.ts'
import type { useWorkspaceSelection } from './useWorkspaceSelection.ts'

export const useWorkspaceActions = ({
  setSelectedProjectId,
  updateTask,
  settings,
  dialogs,
  rootNode,
  toast,
}: {
  setSelectedProjectId: (projectId: string | null) => void
  updateTask: (task: Task) => void
  settings: ReturnType<typeof useSettingsView>
  dialogs: WorkspaceDialogsState
  rootNode: ReturnType<typeof useWorkspaceSelection>['rootNode']
  toast: ReturnType<typeof useToast>
}) => {
  const { requestCloseSettings, openSettings, settingsOpen } = settings

  const reportError = useCallback((err: unknown) => reportLaunchError(toast, err), [toast])
  const setTaskPinned = useCallback(
    (id: string, pinned: boolean) => void api.setTaskPinned({ id, pinned }).catch(reportError),
    [reportError]
  )
  const setTaskArchived = useCallback(
    async (id: string, archived: boolean): Promise<boolean> => {
      try {
        const task = await api.setTaskArchived({ id, archived })
        updateTask(task)
        toast.success(archived ? `已归档「${task.name}」` : `已恢复「${task.name}」`)
        return true
      } catch (error) {
        reportError(error)
        return false
      }
    },
    [reportError, toast, updateTask]
  )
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
      setTaskPinned,
      setTaskArchived,
      closeSettings,
      openGeneralSettings,
      openPresetSettings,
      selectProject,
      recruitRoot,
    }),
    [
      reportError,
      setTaskPinned,
      setTaskArchived,
      closeSettings,
      openGeneralSettings,
      openPresetSettings,
      selectProject,
      recruitRoot,
    ]
  )
}
