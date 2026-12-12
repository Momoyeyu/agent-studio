import { useToast } from '@/ui'
import { preloadWorkspaceDialogs, WorkspaceContent } from './components/WorkspaceContent.tsx'
import { WorkspaceHeader } from './components/WorkspaceHeader.tsx'
import { loadSettingsView } from './components/WorkspaceSettings.tsx'
import { loadTerminalView } from './components/WorkspaceStage.tsx'
import { useIdlePreload } from './hooks/useIdlePreload.ts'
import { useNodeLifecycleActions } from './hooks/useNodeLifecycleActions.ts'
import { useReportsSync } from './hooks/useReportsSync.ts'
import { useSettingsView } from './hooks/useSettingsView.ts'
import { useSkillSyncReminder } from './hooks/useSkillSyncReminder.ts'
import { useWorkspaceActions } from './hooks/useWorkspaceActions.ts'
import { useWorkspaceDialogs } from './hooks/useWorkspaceDialogs.ts'
import { useWorkspacePanels } from './hooks/useWorkspacePanels.ts'
import { useWorkspaceSelection } from './hooks/useWorkspaceSelection.ts'
import { useWorkspaceToasts } from './hooks/useWorkspaceToasts.ts'
import { useStudioStore } from './store.ts'
import { useTheme } from './theme.ts'

const WORKSPACE_PRELOADERS = [loadTerminalView, loadSettingsView, preloadWorkspaceDialogs]

export const App = () => {
  useIdlePreload(WORKSPACE_PRELOADERS)
  const store = useStudioStore()
  const toast = useToast()
  const dialogs = useWorkspaceDialogs()
  const theme = useTheme()
  const settings = useSettingsView()
  const panels = useWorkspacePanels(toast)
  const skillReminder = useSkillSyncReminder(store.ready)
  const lifecycle = useNodeLifecycleActions(store.upsertNode)
  const selection = useWorkspaceSelection(store, dialogs.handoffDetailNodeId)

  const { unreadCount, openReportLink } = useReportsSync({
    taskId: selection.task?.id ?? null,
    panelOpen: panels.reportsPanelOpen,
    reports: store.reports,
    reportsLastReadAt: store.reportsLastReadAt,
    refreshReports: store.refreshReports,
    markReportsRead: store.markReportsRead,
  })

  useWorkspaceToasts({
    toast,
    nodes: store.nodes,
    onHandoffEvent: store.onHandoffEvent,
    onInteractionEscalated: store.onInteractionEscalated,
  })

  const actions = useWorkspaceActions({
    setSelectedProjectId: store.setSelectedProjectId,
    settings,
    dialogs,
    rootNode: selection.rootNode,
    startNode: lifecycle.startNode,
    toast,
  })

  const shell = {
    store,
    selection,
    settings,
    panels,
    dialogs,
    skillReminder,
    lifecycle,
    theme,
    actions,
  }

  return (
    <div className="flex h-full flex-col bg-app text-ink">
      <WorkspaceHeader {...shell} unreadReportsCount={unreadCount} />
      <WorkspaceContent {...shell} onOpenReportLink={openReportLink} />
    </div>
  )
}
