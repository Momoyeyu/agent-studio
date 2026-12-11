import { Play } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, formatErrorMessage, useToast } from '@/ui'
import type { AgentNode, SkillStatus } from '../../shared/types.ts'
import { api } from './api.ts'
import { AgentSidebar } from './components/AgentSidebar.tsx'
import { AppHeader, IS_WINDOWS } from './components/AppHeader.tsx'
import { ProjectRail } from './components/ProjectRail.tsx'
import { RecoveryBanner } from './components/RecoveryBanner.tsx'
import { ReportsPanel } from './components/ReportsPanel.tsx'
import { SkillSyncBanner } from './components/SkillSyncBanner.tsx'
import { SettingsView } from './components/settings/SettingsView.tsx'
import {
  isSkillStartupPromptEnabled,
  isSkillSyncHealthy,
  SKILL_PROMPT_DISMISSED_KEY,
  serializeSkillStartupPromptEnabled,
} from './components/settings/settings-sections.ts'
import { TerminalView } from './components/TerminalView.tsx'
import { HandoffBanner, InteractionBanner } from './components/WorkspaceBanners.tsx'
import { WorkspaceDialogs } from './components/WorkspaceDialogs.tsx'
import { WorkspaceEmptyState } from './components/WorkspaceEmptyState.tsx'
import { usePanelWidth } from './hooks/usePanelWidth.ts'
import { useReportsSync } from './hooks/useReportsSync.ts'
import { useSettingsView } from './hooks/useSettingsView.ts'
import { useWorkspaceDialogs } from './hooks/useWorkspaceDialogs.ts'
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
const SIDEBAR_MIN_WIDTH = 220
const SIDEBAR_MAX_WIDTH = 440

const readStoredReportsPanelOpen = () => {
  try {
    return parseReportsPanelOpen(window.localStorage.getItem(REPORTS_PANEL_OPEN_STORAGE_KEY))
  } catch {
    return true
  }
}

export const App = () => {
  const store = useStudioStore()
  const toast = useToast()
  const dialogs = useWorkspaceDialogs()
  const { theme, setTheme, toggleTheme } = useTheme()
  const {
    settingsOpen,
    settingsSection,
    setSettingsSection,
    setSettingsFormDirty,
    hasPendingSettingsExit,
    settingsGearRef,
    openSettings,
    requestCloseSettings,
    toggleSettings,
    confirmSettingsExit,
    cancelSettingsExit,
  } = useSettingsView()

  const [skillStatus, setSkillStatus] = useState<SkillStatus | null>(null)
  const [skillReminderEnabled, setSkillReminderEnabled] = useState(() => {
    try {
      return isSkillStartupPromptEnabled(window.localStorage.getItem(SKILL_PROMPT_DISMISSED_KEY))
    } catch {
      return true
    }
  })
  const [startingNodeId, setStartingNodeId] = useState<string | null>(null)
  const [retryingHandoffNodeId, setRetryingHandoffNodeId] = useState<string | null>(null)
  const skillCheckedRef = useRef(false)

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
  const [reportsPanelOpen, setReportsPanelOpen] = useState(readStoredReportsPanelOpen)

  const currentProject = store.projects.find((p) => p.id === store.selectedProjectId) ?? null
  const currentTask = store.tasks.find((t) => t.id === store.selectedTaskId) ?? null
  const currentNode = store.nodes.find((n) => n.id === store.selectedNodeId) ?? null
  const rootNode = store.nodes.find((n) => n.id === currentTask?.root_node_id) ?? null
  const currentPreset = currentNode
    ? store.presets.find((p) => p.id === currentNode.preset_id)
    : undefined

  const { unreadCount: unreadReportsCount, openReportLink } = useReportsSync({
    taskId: currentTask?.id ?? null,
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

  useEffect(() => {
    if (!store.ready || skillCheckedRef.current) return
    skillCheckedRef.current = true
    void api
      .getSkillStatus()
      .then(setSkillStatus)
      .catch(() => {
        // Non-fatal: Settings still allows manual installation.
      })
  }, [store.ready])

  useEffect(() => {
    try {
      window.localStorage.setItem(REPORTS_PANEL_OPEN_STORAGE_KEY, reportsPanelOpen ? '1' : '0')
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [reportsPanelOpen])

  const handleSkillReminderEnabledChange = useCallback((enabled: boolean) => {
    setSkillReminderEnabled(enabled)
    try {
      window.localStorage.setItem(
        SKILL_PROMPT_DISMISSED_KEY,
        serializeSkillStartupPromptEnabled(enabled)
      )
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [])

  const { resetWidth: resetSidebarWidth } = sidebar
  const { resetWidth: resetReportsPanelWidth } = reportsPanel
  const handleResetLayout = useCallback(() => {
    resetSidebarWidth()
    resetReportsPanelWidth()
    toast.success('已恢复默认面板宽度')
  }, [resetSidebarWidth, resetReportsPanelWidth, toast])

  const reportError = useCallback((err: unknown) => toast.error(formatErrorMessage(err)), [toast])

  const startNodeWithFeedback = async (node: AgentNode) => {
    if (startingNodeId === node.id) return
    setStartingNodeId(node.id)
    try {
      const updated = await api.startNode(node.task_id, node.id)
      store.upsertNode(updated)
      const live =
        updated.status === 'running' || updated.status === 'idle' || updated.status === 'starting'
      if (!live) {
        toast.error(
          `启动失败：${updated.name} 当前状态为 ${updated.status}${
            updated.exit_code !== null ? ` (code ${updated.exit_code})` : ''
          }`
        )
      }
    } catch (err) {
      reportError(err)
    } finally {
      setStartingNodeId((prev) => (prev === node.id ? null : prev))
    }
  }

  const retryHandoff = (node: AgentNode) => {
    setRetryingHandoffNodeId(node.id)
    void api
      .retryHandoff(node.task_id, node.id)
      .catch(reportError)
      .finally(() => setRetryingHandoffNodeId((prev) => (prev === node.id ? null : prev)))
  }

  const isNodeLive =
    currentNode &&
    (currentNode.status === 'running' ||
      currentNode.status === 'idle' ||
      currentNode.status === 'starting')
  const currentHandoff = currentNode ? store.handoffs[currentNode.id] : undefined
  const currentInteraction = currentNode ? store.interactionsByNode[currentNode.id] : undefined
  const showInteractionBanner =
    Boolean(currentInteraction) &&
    (currentInteraction?.escalated_to_user === true || currentHandoff?.status !== 'waiting_user')
  const showSkillDot = skillStatus !== null && !isSkillSyncHealthy(skillStatus)

  return (
    <div className="flex h-full flex-col bg-app text-ink">
      <AppHeader
        settingsOpen={settingsOpen}
        sidebarWidth={sidebar.width}
        project={currentProject}
        tasks={store.tasks}
        task={currentTask}
        node={currentNode}
        preset={currentPreset}
        presets={store.presets}
        startingNode={currentNode ? startingNodeId === currentNode.id : false}
        reportsPanelOpen={reportsPanelOpen}
        unreadReportsCount={unreadReportsCount}
        onCloseSettings={() => requestCloseSettings()}
        onSelectTask={store.setSelectedTaskId}
        onNewTask={dialogs.openTask}
        onRenameTask={dialogs.setRenameTaskId}
        onDeleteTask={dialogs.setDeleteTaskId}
        onToggleReports={() => setReportsPanelOpen((open) => !open)}
        onHandoffNode={dialogs.setHandoffNode}
        onStartNode={(node) => void startNodeWithFeedback(node)}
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
        skillStatus={skillReminderEnabled ? skillStatus : null}
        onSkillStatusChange={setSkillStatus}
        onOpenSettings={() => openSettings('general')}
      />

      <div className="flex min-h-0 flex-1">
        <ProjectRail
          projects={store.projects}
          selectedProjectId={store.selectedProjectId}
          settingsOpen={settingsOpen}
          settingsGearRef={settingsGearRef}
          theme={theme}
          showSkillDot={showSkillDot}
          onSelectProject={(project) => {
            if (settingsOpen) {
              requestCloseSettings(() => store.setSelectedProjectId(project.id))
            } else {
              store.setSelectedProjectId(project.id)
            }
          }}
          onNewProject={dialogs.openProject}
          onRenameProject={dialogs.setRenameProject}
          onDeleteProject={dialogs.setDeleteProject}
          onToggleTheme={toggleTheme}
          onToggleSettings={toggleSettings}
        />

        <div className="flex min-h-0 min-w-0 flex-1" hidden={settingsOpen} inert={settingsOpen}>
          <AgentSidebar
            store={store}
            project={currentProject}
            task={currentTask}
            rootNode={rootNode}
            panel={sidebar}
            minWidth={SIDEBAR_MIN_WIDTH}
            maxWidth={SIDEBAR_MAX_WIDTH}
            onStartNode={(node) => void startNodeWithFeedback(node)}
            onRecruitNode={dialogs.setRecruitParent}
            onHandoffNode={dialogs.setHandoffNode}
            onDeleteNode={dialogs.setDeleteNode}
            onNewProject={dialogs.openProject}
            onNewTask={dialogs.openTask}
            onError={reportError}
          />

          <main className="relative flex min-w-0 flex-1 flex-col bg-terminal">
            {currentNode && currentHandoff && (
              <HandoffBanner
                handoff={currentHandoff}
                retrying={retryingHandoffNodeId === currentNode.id}
                onShowDetail={() => dialogs.setHandoffDetailNodeId(currentNode.id)}
                onRetry={() => retryHandoff(currentNode)}
              />
            )}
            {currentNode && currentInteraction && showInteractionBanner && (
              <InteractionBanner
                interaction={currentInteraction}
                onDismiss={() => void api.dismissInteraction(currentNode.id).catch(reportError)}
              />
            )}
            <div className="relative min-h-0 flex-1">
              {currentNode ? (
                <>
                  <TerminalView
                    nodeId={currentNode.id}
                    nodes={store.nodes}
                    presets={store.presets}
                    projectRootDir={currentProject?.root_dir ?? null}
                    onTerminalData={store.onTerminalData}
                  />
                  {!isNodeLive && (
                    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-terminal/45 p-6 backdrop-blur-[1px]">
                      <div className="pointer-events-auto relative z-10 flex flex-col items-center gap-4 rounded-[var(--as-radius-lg)] border border-line bg-panel/95 px-6 py-5 text-center shadow-popover">
                        <p className="text-[13.5px] text-muted">
                          {currentNode.status === 'exited'
                            ? `进程已退出 (code ${currentNode.exit_code ?? 0})`
                            : 'Agent 尚未运行'}
                        </p>
                        <Button
                          variant="secondary"
                          loading={startingNodeId === currentNode.id}
                          onClick={() => void startNodeWithFeedback(currentNode)}
                        >
                          <Play />
                          启动 Agent
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <WorkspaceEmptyState
                  error={store.error}
                  ready={store.ready}
                  hasProject={Boolean(currentProject)}
                  hasTask={Boolean(currentTask)}
                  hasRootNode={Boolean(rootNode)}
                  onNewProject={dialogs.openProject}
                  onNewTask={dialogs.openTask}
                  onRecruit={() => rootNode && dialogs.setRecruitParent(rootNode)}
                />
              )}
            </div>
          </main>

          {currentTask && reportsPanelOpen && (
            <ReportsPanel
              taskId={currentTask.id}
              reports={store.reports}
              nodes={store.nodes}
              presets={store.presets}
              loading={store.reportsLoading && store.reports.length === 0}
              width={reportsPanel.width}
              resizing={reportsPanel.resizing}
              onResizeStart={reportsPanel.startResize}
              onWidthChange={reportsPanel.setWidth}
              onResetWidth={reportsPanel.resetWidth}
              onCollapse={() => setReportsPanelOpen(false)}
              onDeleteReport={store.deleteReport}
              onOpenLink={openReportLink}
            />
          )}
        </div>

        {settingsOpen && (
          <SettingsView
            section={settingsSection}
            onSectionChange={setSettingsSection}
            presets={store.presets}
            theme={theme}
            onThemeChange={setTheme}
            skillStatus={skillStatus}
            onSkillStatusChange={setSkillStatus}
            skillReminderEnabled={skillReminderEnabled}
            onSkillReminderEnabledChange={handleSkillReminderEnabledChange}
            reportsPanelOpen={reportsPanelOpen}
            onReportsPanelOpenChange={setReportsPanelOpen}
            onResetLayout={handleResetLayout}
            recoveryStatus={store.recoveryStatus}
            onRetryFailedRecovery={store.retryFailedRecovery}
            kernelReady={store.ready}
            onDirtyChange={setSettingsFormDirty}
          />
        )}
      </div>

      <WorkspaceDialogs
        store={store}
        currentTask={currentTask}
        dialogs={dialogs}
        settingsExitPending={hasPendingSettingsExit}
        onConfirmSettingsExit={confirmSettingsExit}
        onCancelSettingsExit={cancelSettingsExit}
      />
    </div>
  )
}
