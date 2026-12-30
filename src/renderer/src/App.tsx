import { useMemo } from 'react'
import { useToast } from '@/ui'
import { useReferenceCopy } from './components/use-reference-copy.ts'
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
import { useTheme } from './theme.ts'

const WORKSPACE_PRELOADERS = [loadTerminalView, loadSettingsView, preloadWorkspaceDialogs]

const useWorkspaceShell = () => {
  useIdlePreload(WORKSPACE_PRELOADERS)
  useReferenceCopy()
  const store = useStudioStore()
  useRendererDecisionNotifications()
  const toast = useToast()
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
    ready: store.ready && !settings.settingsOpen,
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
  })

  useWorkspaceShortcuts({
    hasTask: Boolean(selection.task),
    voiceNodeId:
      settings.settingsOpen || panels.diffLayout?.overlay ? null : (selection.node?.id ?? null),
    onToggleSidebar: panels.toggleSidebar,
    onToggleReports: panels.toggleReportsPanel,
    onSearchAgents: panels.openSidebarSearch,
  })

  useWorkspaceToasts({
    toast,
    nodes: store.allNodes,
    onHandoffEvent: store.onHandoffEvent,
    onInteractionEscalated: store.onInteractionEscalated,
    onInputRejected: store.onInputRejected,
  })

  const actions = useWorkspaceActions({
    setSelectedProjectId: store.setSelectedProjectId,
    updateTask: store.updateTask,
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

  return { shell, toast, unreadCount, openReportLink, attentionByTask, attentionByProject }
}

export const App = () => {
  const { shell, toast, unreadCount, openReportLink, attentionByTask, attentionByProject } =
    useWorkspaceShell()
  const { store, settings, panels, selection, dialogs } = shell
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
        attentionByTask={attentionByTask}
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
