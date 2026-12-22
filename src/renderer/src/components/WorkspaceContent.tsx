import { lazy, Suspense, useEffect } from 'react'
import { useWorkspaceTree, type WorkspaceTree } from '../hooks/useWorkspaceTree.ts'
import { showTerminalView } from '../node-view-store.ts'
import { REVEAL_NODE_EVENT, revealNodeInSidebar } from '../notification-navigation.ts'
import type { ProjectAttentionSummary, TaskAttentionSummary } from '../workspace-badges.ts'
import { AgentSidebar } from './AgentSidebar.tsx'
import { isSkillSyncHealthy } from './settings/settings-sections.ts'
import { TaskSidebar } from './TaskSidebar.tsx'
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
  attentionByTask: ReadonlyMap<string, TaskAttentionSummary>
  onOpenReportLink: (url: string) => void
}

const WorkspacePanelsRow = ({
  tree,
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
  attentionByTask,
  onOpenReportLink,
}: WorkspaceContentProps & { tree: WorkspaceTree }) => {
  const { project, task, node, rootNode, handoff, interaction } = selection
  const showSkillDot =
    skillReminder.skillStatus !== null && !isSkillSyncHealthy(skillReminder.skillStatus)

  return (
    <div className="flex min-h-0 flex-1">
      {panels.sidebarOpen && (
        <TaskSidebar
          tree={tree}
          store={store}
          dialogs={dialogs}
          actions={actions}
          panels={panels}
          settings={settings}
          theme={theme}
          showSkillDot={showSkillDot}
          attentionByProject={attentionByProject}
          attentionByTask={attentionByTask}
        />
      )}

      {panels.agentSidebarVisible && tree.agentItem && (
        <AgentSidebar
          tree={tree}
          item={tree.agentItem}
          store={store}
          dialogs={dialogs}
          actions={actions}
          panels={panels}
          settings={settings}
          theme={theme}
          showSkillDot={showSkillDot}
          attentionByTask={attentionByTask}
        />
      )}

      <WorkspaceBody
        settingsOpen={settings.settingsOpen}
        panels={panels}
        nodes={store.nodes}
        allNodes={store.allNodes}
        projectTasks={store.tasks}
        presets={store.presets}
        recoveryStatus={store.recoveryStatus}
        kernelBootId={store.kernelBootId}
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
        onRecruitRoot={actions.recruitRoot}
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
        actions={actions}
        panels={panels}
        settings={settings}
        skillReminder={skillReminder}
        store={store}
        theme={theme}
      />
    </div>
  )
}

const WorkspaceOverlays = ({
  tree,
  store,
  selection,
  settings,
  dialogs,
  actions,
}: WorkspaceShellProps & { tree: WorkspaceTree }) => (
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
      onSelectCreatedTask={(task, root) => {
        tree.setQuery('')
        store.selectCreatedTask(task, root)
      }}
      onRecruited={(node) => {
        store.upsertNode(node)
        const task = store.activeTasks.find(({ id }) => id === node.task_id)
        if (!task) return
        revealNodeInSidebar(task.id, node.id, [...store.allNodes, node])
        store.navigateToNode({ projectId: task.project_id, taskId: task.id, nodeId: node.id })
      }}
      onUpsertNode={store.upsertNode}
      onTaskMoved={tree.handleTaskMoved}
      onConfirmSettingsExit={settings.confirmSettingsExit}
      onCancelSettingsExit={settings.cancelSettingsExit}
      onOpenPresetSettings={actions.openPresetSettings}
      onOpenTerminal={(node) => {
        const task = store.activeTasks.find(({ id }) => id === node.task_id)
        if (task)
          store.navigateToNode({ projectId: task.project_id, taskId: task.id, nodeId: node.id })
        showTerminalView()
      }}
    />
  </Suspense>
)

export const WorkspaceContent = (props: WorkspaceContentProps) => {
  const tree = useWorkspaceTree(props.store, props.actions.setTaskPinned)
  const { expandAgentSidebar } = props.panels
  useEffect(() => {
    window.addEventListener(REVEAL_NODE_EVENT, expandAgentSidebar)
    return () => window.removeEventListener(REVEAL_NODE_EVENT, expandAgentSidebar)
  }, [expandAgentSidebar])
  return (
    <>
      <WorkspacePanelsRow {...props} tree={tree} />
      <WorkspaceOverlays {...props} tree={tree} />
    </>
  )
}
