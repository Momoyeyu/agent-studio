import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode, Project } from '../../shared/types.ts'
import { api } from './api.ts'
import { AppHeader, IS_WINDOWS } from './components/AppHeader.tsx'
import { ProjectRail } from './components/ProjectRail.tsx'
import { RecoveryBanner } from './components/RecoveryBanner.tsx'
import { SkillSyncBanner } from './components/SkillSyncBanner.tsx'
import { isSkillSyncHealthy } from './components/settings/settings-sections.ts'
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, WorkspaceBody } from './components/WorkspaceBody.tsx'
import { loadSettingsView, WorkspaceSettings } from './components/WorkspaceSettings.tsx'
import { loadTerminalView } from './components/WorkspaceStage.tsx'
import { useIdlePreload } from './hooks/useIdlePreload.ts'
import { useNodeLifecycleActions } from './hooks/useNodeLifecycleActions.ts'
import { usePanelWidth } from './hooks/usePanelWidth.ts'
import { useReportsSync } from './hooks/useReportsSync.ts'
import { useSettingsView } from './hooks/useSettingsView.ts'
import { useSkillSyncReminder } from './hooks/useSkillSyncReminder.ts'
import { useWorkspaceDialogs } from './hooks/useWorkspaceDialogs.ts'
import { useWorkspaceSelection } from './hooks/useWorkspaceSelection.ts'
import { useWorkspaceToasts } from './hooks/useWorkspaceToasts.ts'
import {
  parseReportsPanelOpen,
  parseReportsPanelWidth,
  REPORTS_PANEL_DEFAULT_WIDTH,
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  REPORTS_PANEL_OPEN_STORAGE_KEY,
  REPORTS_PANEL_WIDTH_STORAGE_KEY,
} from './reports-types.ts'
import { useStudioStore } from './store.ts'
import { useTheme } from './theme.ts'

const SIDEBAR_STORAGE_KEY = 'agent-studio-sidebar-width'
const SIDEBAR_DEFAULT_WIDTH = 276

const loadWorkspaceDialogs = () => import('./components/WorkspaceDialogs.tsx')
const WorkspaceDialogs = lazy(() =>
  loadWorkspaceDialogs().then((m) => ({ default: m.WorkspaceDialogs }))
)

const WORKSPACE_PRELOADERS = [loadTerminalView, loadSettingsView, loadWorkspaceDialogs]

const readStoredReportsPanelOpen = () => {
  try {
    return parseReportsPanelOpen(window.localStorage.getItem(REPORTS_PANEL_OPEN_STORAGE_KEY))
  } catch {
    return true
  }
}

const useReportsPanelOpen = () => {
  const [reportsPanelOpen, setReportsPanelOpen] = useState(readStoredReportsPanelOpen)
  useEffect(() => {
    try {
      window.localStorage.setItem(REPORTS_PANEL_OPEN_STORAGE_KEY, reportsPanelOpen ? '1' : '0')
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [reportsPanelOpen])
  const toggleReportsPanel = useCallback(() => setReportsPanelOpen((open) => !open), [])
  const collapseReportsPanel = useCallback(() => setReportsPanelOpen(false), [])
  return { reportsPanelOpen, setReportsPanelOpen, toggleReportsPanel, collapseReportsPanel }
}

export const App = () => {
  useIdlePreload(WORKSPACE_PRELOADERS)
  const store = useStudioStore()
  const toast = useToast()
  const dialogs = useWorkspaceDialogs()
  const { theme, setTheme, toggleTheme } = useTheme()
  const settings = useSettingsView()
  const { startingNodeId, retryingHandoffNodeId, startNode, retryHandoff } =
    useNodeLifecycleActions(store.upsertNode)
  const skillReminder = useSkillSyncReminder(store.ready)

  const sidebar = usePanelWidth({
    storageKey: SIDEBAR_STORAGE_KEY,
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    side: 'right',
  })
  const reportsPanel = usePanelWidth({
    storageKey: REPORTS_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: REPORTS_PANEL_DEFAULT_WIDTH,
    min: REPORTS_PANEL_MIN_WIDTH,
    max: REPORTS_PANEL_MAX_WIDTH,
    side: 'left',
    parse: parseReportsPanelWidth,
  })
  const { reportsPanelOpen, setReportsPanelOpen, toggleReportsPanel, collapseReportsPanel } =
    useReportsPanelOpen()

  const selection = useWorkspaceSelection(store, dialogs.handoffDetailNodeId)
  const { project, task, node, rootNode, preset } = selection

  const { unreadCount: unreadReportsCount, openReportLink } = useReportsSync({
    taskId: task?.id ?? null,
    panelOpen: reportsPanelOpen,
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

  useEffect(() => {
    if (!IS_WINDOWS) return
    void api.syncTheme(theme).catch(() => undefined)
  }, [theme])

  const { resetWidth: resetSidebarWidth } = sidebar
  const { resetWidth: resetReportsPanelWidth } = reportsPanel
  const { requestCloseSettings, openSettings } = settings
  const { setSelectedProjectId } = store

  const handleResetLayout = useCallback(() => {
    resetSidebarWidth()
    resetReportsPanelWidth()
    toast.success('已恢复默认面板宽度')
  }, [resetSidebarWidth, resetReportsPanelWidth, toast])
  const reportError = useCallback((err: unknown) => toast.error(formatErrorMessage(err)), [toast])
  const handleCloseSettings = useCallback(() => requestCloseSettings(), [requestCloseSettings])
  const handleOpenGeneralSettings = useCallback(() => openSettings('general'), [openSettings])
  const handleStartNode = useCallback(
    (node: AgentNode) => {
      void startNode(node)
    },
    [startNode]
  )
  const handleSelectProject = useCallback(
    (project: Project) => {
      const select = () => setSelectedProjectId(project.id)
      if (settings.settingsOpen) requestCloseSettings(select)
      else select()
    },
    [settings.settingsOpen, requestCloseSettings, setSelectedProjectId]
  )
  const handleRecruitRoot = useCallback(() => {
    if (rootNode) dialogs.setRecruitParent(rootNode)
  }, [rootNode, dialogs])

  const showSkillDot =
    skillReminder.skillStatus !== null && !isSkillSyncHealthy(skillReminder.skillStatus)

  return (
    <div className="flex h-full flex-col bg-app text-ink">
      <AppHeader
        settingsOpen={settings.settingsOpen}
        sidebarWidth={sidebar.width}
        project={project}
        tasks={store.tasks}
        task={task}
        node={node}
        preset={preset}
        presets={store.presets}
        startingNode={node ? startingNodeId === node.id : false}
        reportsPanelOpen={reportsPanelOpen}
        unreadReportsCount={unreadReportsCount}
        onCloseSettings={handleCloseSettings}
        onSelectTask={store.setSelectedTaskId}
        onNewTask={dialogs.openTask}
        onRenameTask={dialogs.setRenameTaskId}
        onDeleteTask={dialogs.setDeleteTaskId}
        onToggleReports={toggleReportsPanel}
        onHandoffNode={dialogs.setHandoffNode}
        onStartNode={handleStartNode}
        onDeleteNode={dialogs.setDeleteNode}
      />

      <RecoveryBanner
        recoveryStatus={store.recoveryStatus}
        onCancel={store.cancelRecovery}
        onRetryFailed={store.retryFailedRecovery}
        onDismiss={store.dismissRecovery}
        onError={reportError}
      />
      <SkillSyncBanner
        skillStatus={skillReminder.skillReminderEnabled ? skillReminder.skillStatus : null}
        onSkillStatusChange={skillReminder.setSkillStatus}
        onOpenSettings={handleOpenGeneralSettings}
      />

      <div className="flex min-h-0 flex-1">
        <ProjectRail
          projects={store.projects}
          selectedProjectId={store.selectedProjectId}
          settingsOpen={settings.settingsOpen}
          settingsGearRef={settings.settingsGearRef}
          theme={theme}
          showSkillDot={showSkillDot}
          onSelectProject={handleSelectProject}
          onNewProject={dialogs.openProject}
          onRenameProject={dialogs.setRenameProject}
          onDeleteProject={dialogs.setDeleteProject}
          onToggleTheme={toggleTheme}
          onToggleSettings={settings.toggleSettings}
        />

        <WorkspaceBody
          settingsOpen={settings.settingsOpen}
          sidebar={sidebar}
          reportsPanel={reportsPanel}
          reportsPanelOpen={reportsPanelOpen}
          nodes={store.nodes}
          presets={store.presets}
          interactionsByNode={store.interactionsByNode}
          selectedNodeId={store.selectedNodeId}
          project={project}
          task={task}
          node={node}
          rootNode={rootNode}
          handoff={selection.handoff}
          interaction={selection.interaction}
          startingNodeId={startingNodeId}
          retryingHandoffNodeId={retryingHandoffNodeId}
          error={store.error}
          ready={store.ready}
          reports={store.reports}
          reportsLoading={store.reportsLoading}
          onSelectNode={store.selectNodeAndMarkRead}
          onStartNode={handleStartNode}
          onRetryHandoff={retryHandoff}
          onRecruitNode={dialogs.setRecruitParent}
          onRecruitRoot={handleRecruitRoot}
          onHandoffNode={dialogs.setHandoffNode}
          onDeleteNode={dialogs.setDeleteNode}
          onShowHandoffDetail={dialogs.setHandoffDetailNodeId}
          onNewProject={dialogs.openProject}
          onNewTask={dialogs.openTask}
          onError={reportError}
          onCollapseReports={collapseReportsPanel}
          onDeleteReport={store.deleteReport}
          onOpenReportLink={openReportLink}
          onTerminalData={store.onTerminalData}
          onNodeLifecycle={store.onNodeLifecycle}
        />

        <WorkspaceSettings
          settings={settings}
          presets={store.presets}
          theme={theme}
          onThemeChange={setTheme}
          skillStatus={skillReminder.skillStatus}
          onSkillStatusChange={skillReminder.setSkillStatus}
          skillReminderEnabled={skillReminder.skillReminderEnabled}
          onSkillReminderEnabledChange={skillReminder.handleSkillReminderEnabledChange}
          reportsPanelOpen={reportsPanelOpen}
          onReportsPanelOpenChange={setReportsPanelOpen}
          onResetLayout={handleResetLayout}
          recoveryStatus={store.recoveryStatus}
          onRetryFailedRecovery={store.retryFailedRecovery}
          kernelReady={store.ready}
        />
      </div>

      <Suspense fallback={null}>
        <WorkspaceDialogs
          presets={store.presets}
          selectedProjectId={store.selectedProjectId}
          currentTaskName={task?.name ?? null}
          handoffDetail={selection.handoffDetail}
          handoffDetailNodeName={selection.handoffDetailNodeName}
          dialogs={dialogs}
          settingsExitPending={settings.hasPendingSettingsExit}
          onSelectCreatedTask={store.selectCreatedTask}
          onSelectNode={store.selectNode}
          onUpsertNode={store.upsertNode}
          onConfirmSettingsExit={settings.confirmSettingsExit}
          onCancelSettingsExit={settings.cancelSettingsExit}
        />
      </Suspense>
    </div>
  )
}
