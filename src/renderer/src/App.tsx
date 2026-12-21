import { useEffect, useMemo } from 'react'
import { useToast } from '@/ui'
import { WorkspaceAmbientLayer } from './components/WorkspaceAmbientLayer.tsx'
import { preloadWorkspaceDialogs, WorkspaceContent } from './components/WorkspaceContent.tsx'
import { WorkspaceHeader } from './components/WorkspaceHeader.tsx'
import { loadSettingsView } from './components/WorkspaceSettings.tsx'
import { loadTerminalView } from './components/WorkspaceStage.tsx'
import { useAutoStartSelectedNode } from './hooks/useAutoStartSelectedNode.ts'
import { useIdlePreload } from './hooks/useIdlePreload.ts'
import { useNodeLifecycleActions } from './hooks/useNodeLifecycleActions.ts'
import { useReportsSync } from './hooks/useReportsSync.ts'
import { useSettingsView } from './hooks/useSettingsView.ts'
import { useSkillSyncReminder } from './hooks/useSkillSyncReminder.ts'
import { useWorkspaceActions } from './hooks/useWorkspaceActions.ts'
import { useWorkspaceAttention } from './hooks/useWorkspaceAttention.ts'
import { useWorkspaceDialogs } from './hooks/useWorkspaceDialogs.ts'
import { useWorkspacePanels } from './hooks/useWorkspacePanels.ts'
import { useWorkspaceSelection } from './hooks/useWorkspaceSelection.ts'
import { useWorkspaceShortcuts } from './hooks/useWorkspaceShortcuts.ts'
import { useWorkspaceToasts } from './hooks/useWorkspaceToasts.ts'
import { useRendererDecisionNotifications } from './notifications/renderer-decision-notifications.ts'
import { useStudioStore } from './store.ts'
import { bindCliInstallToast } from './store-cli-install.ts'
import { useTheme } from './theme.ts'

const WORKSPACE_PRELOADERS = [loadTerminalView, loadSettingsView, preloadWorkspaceDialogs]

export const App = () => {
  useIdlePreload(WORKSPACE_PRELOADERS)
  const store = useStudioStore()
  // After useStudioStore so the store drains pre-mount buffered Kernel events first.
  useRendererDecisionNotifications()
  const toast = useToast()
  useEffect(() => bindCliInstallToast(toast), [toast])
  const dialogs = useWorkspaceDialogs()
  const theme = useTheme()
  const settings = useSettingsView()
  const panels = useWorkspacePanels(
    toast,
    store.selectedProjectId,
    store.selectedTaskId,
    store.reportsLastReadByTask,
    store.selectedNodeId
  )
  const skillReminder = useSkillSyncReminder(store.ready)
  const lifecycle = useNodeLifecycleActions()
  const selection = useWorkspaceSelection(store, dialogs.handoffDetailNodeId)
  useAutoStartSelectedNode({
    ready: store.ready,
    selectedNodeId: store.selectedNodeId,
    node: selection.node,
    recoveryStatus: store.recoveryStatus,
    upsertNode: store.upsertNode,
  })
  const projectTaskIds = useMemo(() => store.tasks.map((task) => task.id), [store.tasks])
  const { attentionByTask, attentionByProject } = useWorkspaceAttention(store)

  const { unreadCount, openReportLink } = useReportsSync({
    taskId: selection.task?.id ?? null,
    scope: panels.reportsScope,
    projectTaskIds,
    panelVisible: Boolean(selection.task) && panels.reportsVisible && !settings.settingsOpen,
    reportsByTask: store.reportsByTask,
    reportsLastReadByTask: store.reportsLastReadByTask,
    refreshReports: store.refreshReports,
    markReportsRead: store.markReportsRead,
  })

  useWorkspaceShortcuts({
    hasTask: Boolean(selection.task),
    onToggleSidebar: panels.toggleSidebar,
    onToggleReports: panels.toggleReportsPanel,
    onSearchAgents: panels.openSidebarSearch,
  })

  useWorkspaceToasts({
    toast,
    nodes: store.nodes,
    onHandoffEvent: store.onHandoffEvent,
    onInteractionEscalated: store.onInteractionEscalated,
    onInputRejected: store.onInputRejected,
  })

  const actions = useWorkspaceActions({
    setSelectedProjectId: store.setSelectedProjectId,
    settings,
    dialogs,
    rootNode: selection.rootNode,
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
      <WorkspaceHeader
        {...shell}
        unreadReportsCount={unreadCount}
        attentionByTask={attentionByTask}
      />
      <WorkspaceContent
        {...shell}
        attentionByProject={attentionByProject}
        onOpenReportLink={openReportLink}
      />
      <WorkspaceAmbientLayer
        store={store}
        toast={toast}
        settings={settings}
        panels={panels}
        hasProject={Boolean(selection.project)}
        hasTask={Boolean(selection.task)}
        onNewProject={dialogs.openProject}
        onNewTask={dialogs.openTask}
      />
    </div>
  )
}
