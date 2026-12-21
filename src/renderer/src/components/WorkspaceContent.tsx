import { lazy, Suspense } from 'react'
import type { ProjectAttentionSummary } from '../workspace-badges.ts'
import { ProjectRail } from './ProjectRail.tsx'
import { isSkillSyncHealthy } from './settings/settings-sections.ts'
import { WorkspaceBody } from './WorkspaceBody.tsx'
import { WorkspaceSettings } from './WorkspaceSettings.tsx'
import type { WorkspaceShellProps } from './workspace-types.ts'

const loadWorkspaceDialogs = () => import('./WorkspaceDialogs.tsx')
const WorkspaceDialogs = lazy(() =>
  loadWorkspaceDialogs().then((m) => ({ default: m.WorkspaceDialogs }))
)

export const preloadWorkspaceDialogs = loadWorkspaceDialogs

type WorkspaceContentProps = WorkspaceShellProps & {
  attentionByProject: ReadonlyMap<string | null, ProjectAttentionSummary>
  onOpenReportLink: (url: string) => void
}

const WorkspacePanelsRow = ({
  store,
  selection,
  settings,
  panels,
  dialogs,
  skillReminder,
  lifecycle,
  theme,
  actions,
  attentionByProject,
  onOpenReportLink,
}: WorkspaceContentProps) => {
  const { project, task, node, rootNode, handoff, interaction } = selection
  const showSkillDot =
    skillReminder.skillStatus !== null && !isSkillSyncHealthy(skillReminder.skillStatus)

  return (
    <div className="flex min-h-0 flex-1">
      <ProjectRail
        projects={store.projects}
        selectedProjectId={store.selectedProjectId}
        attentionByProject={attentionByProject}
        settingsOpen={settings.settingsOpen}
        settingsGearRef={settings.settingsGearRef}
        theme={theme.theme}
        showSkillDot={showSkillDot}
        onSelectProject={actions.selectProject}
        onNewProject={dialogs.openProject}
        onRenameProject={dialogs.setRenameProject}
        onEditProject={dialogs.setEditProject}
        onDeleteProject={dialogs.setDeleteProject}
        onToggleTheme={theme.toggleTheme}
        onToggleSettings={settings.toggleSettings}
      />

      <WorkspaceBody
        settingsOpen={settings.settingsOpen}
        panels={panels}
        nodes={store.nodes}
        allNodes={store.allNodes}
        projectTasks={store.tasks}
        presets={store.presets}
        recoveryStatus={store.recoveryStatus}
        kernelBootId={store.kernelBootId}
        interactionsByNode={store.interactionsByNode}
        selectedNodeId={store.selectedNodeId}
        project={project}
        task={task}
        node={node}
        rootNode={rootNode}
        handoff={handoff}
        interaction={interaction}
        retryingHandoffNodeId={lifecycle.retryingHandoffNodeId}
        error={store.error}
        ready={store.ready}
        reports={store.reports}
        reportsByTask={store.reportsByTask}
        reportsLoading={store.reportsLoading}
        reportsLoadingByTask={store.reportsLoadingByTask}
        onSelectTask={store.setSelectedTaskId}
        onSelectNode={store.selectNode}
        onRetryHandoff={lifecycle.retryHandoff}
        onRecruitNode={dialogs.setRecruitParent}
        onRecruitTopLevel={dialogs.setRecruitRootTask}
        onRecruitRoot={actions.recruitRoot}
        onOpenNodeSettings={dialogs.setNodeSettingsNode}
        onHandoffNode={dialogs.setHandoffNode}
        onDeleteNode={dialogs.setDeleteNode}
        onShowHandoffDetail={dialogs.setHandoffDetailNodeId}
        onNewProject={dialogs.openProject}
        onNewTask={dialogs.openTask}
        onError={actions.reportError}
        onDeleteReport={store.deleteReport}
        onMarkReportsRead={store.markReportsRead}
        onFlushReportsRead={store.flushReportsRead}
        onOpenReportLink={onOpenReportLink}
        onTerminalData={store.onTerminalData}
        onNodeLifecycle={store.onNodeLifecycle}
      />

      <WorkspaceSettings
        settings={settings}
        presets={store.presets}
        theme={theme.theme}
        onThemeChange={theme.setTheme}
        skillReminder={skillReminder}
        panels={panels}
        recoveryStatus={store.recoveryStatus}
        onRetryFailedRecovery={store.retryFailedRecovery}
        kernelReady={store.ready}
      />
    </div>
  )
}

const WorkspaceOverlays = ({
  store,
  selection,
  settings,
  dialogs,
  actions,
}: WorkspaceShellProps) => (
  <Suspense fallback={null}>
    <WorkspaceDialogs
      projects={store.projects}
      allTasks={store.allTasks}
      presets={store.presets}
      allNodes={store.allNodes}
      interactionsByNode={store.interactionsByNode}
      selectedProjectId={store.selectedProjectId}
      handoffDetail={selection.handoffDetail}
      handoffDetailNodeName={selection.handoffDetailNodeName}
      dialogs={dialogs}
      settingsExitPending={settings.hasPendingSettingsExit}
      onSelectCreatedTask={store.selectCreatedTask}
      onSelectNode={store.selectNode}
      onUpsertNode={store.upsertNode}
      onTaskMoved={store.upsertTask}
      onConfirmSettingsExit={settings.confirmSettingsExit}
      onCancelSettingsExit={settings.cancelSettingsExit}
      onOpenPresetSettings={actions.openPresetSettings}
    />
  </Suspense>
)

export const WorkspaceContent = (props: WorkspaceContentProps) => (
  <>
    <WorkspacePanelsRow {...props} />
    <WorkspaceOverlays {...props} />
  </>
)
