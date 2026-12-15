import type { TaskAttentionSummary } from '../workspace-badges.ts'
import { AppHeader } from './AppHeader.tsx'
import { RecoveryBanner } from './RecoveryBanner.tsx'
import { SkillSyncBanner } from './SkillSyncBanner.tsx'
import type { WorkspaceShellProps } from './workspace-types.ts'

export const WorkspaceHeader = ({
  store,
  selection,
  settings,
  panels,
  dialogs,
  skillReminder,
  lifecycle,
  actions,
  unreadReportsCount,
  attentionByTask,
}: WorkspaceShellProps & {
  unreadReportsCount: number
  attentionByTask: ReadonlyMap<string, TaskAttentionSummary>
}) => {
  const { project, task, node, preset, interaction } = selection
  return (
    <>
      <AppHeader
        settingsOpen={settings.settingsOpen}
        sidebarOpen={panels.sidebarOpen}
        sidebarWidth={panels.sidebar.width}
        project={project}
        tasks={store.tasks}
        task={task}
        attentionByTask={attentionByTask}
        node={node}
        preset={preset}
        presets={store.presets}
        interaction={interaction}
        startingNode={node ? lifecycle.startingNodeId === node.id : false}
        reportsPanelOpen={panels.reportsPanelOpen}
        unreadReportsCount={unreadReportsCount}
        onCloseSettings={actions.closeSettings}
        onToggleSidebar={panels.toggleSidebar}
        onSelectTask={store.setSelectedTaskId}
        onNewTask={dialogs.openTask}
        onRenameTask={dialogs.setRenameTaskId}
        onDeleteTask={dialogs.setDeleteTaskId}
        onToggleReports={panels.toggleReportsPanel}
        onOpenNodeSettings={dialogs.setNodeSettingsNode}
        onHandoffNode={dialogs.setHandoffNode}
        onStartNode={actions.startNode}
        onDeleteNode={dialogs.setDeleteNode}
      />

      <RecoveryBanner
        recoveryStatus={store.recoveryStatus}
        onCancel={store.cancelRecovery}
        onRetryFailed={store.retryFailedRecovery}
        onDismiss={store.dismissRecovery}
        onError={actions.reportError}
      />
      <SkillSyncBanner
        skillStatus={skillReminder.skillReminderEnabled ? skillReminder.skillStatus : null}
        onSkillStatusChange={skillReminder.setSkillStatus}
        onOpenSettings={actions.openGeneralSettings}
      />
    </>
  )
}
