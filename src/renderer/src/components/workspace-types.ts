import type { useNodeLifecycleActions } from '../hooks/useNodeLifecycleActions.ts'
import type { useSettingsView } from '../hooks/useSettingsView.ts'
import type { useSkillSyncReminder } from '../hooks/useSkillSyncReminder.ts'
import type { useWorkspaceActions } from '../hooks/useWorkspaceActions.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import type { useWorkspacePanels } from '../hooks/useWorkspacePanels.ts'
import type { useWorkspaceSelection } from '../hooks/useWorkspaceSelection.ts'
import type { useStudioStore } from '../store.ts'
import type { useTheme } from '../theme.ts'

export interface WorkspaceShellProps {
  store: ReturnType<typeof useStudioStore>
  selection: ReturnType<typeof useWorkspaceSelection>
  settings: ReturnType<typeof useSettingsView>
  panels: ReturnType<typeof useWorkspacePanels>
  dialogs: WorkspaceDialogsState
  skillReminder: ReturnType<typeof useSkillSyncReminder>
  lifecycle: ReturnType<typeof useNodeLifecycleActions>
  theme: ReturnType<typeof useTheme>
  actions: ReturnType<typeof useWorkspaceActions>
}
