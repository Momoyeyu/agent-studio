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
        agentSidebarOpen={panels.agentSidebarOpen}
        agentSidebarVisible={panels.agentSidebarVisible}
        agentSidebarWidth={panels.agentSidebar.width}
        project={project}
        projects={store.projects}
        tasks={store.activeTasks}
        task={task}
        attentionByTask={attentionByTask}
        node={node}
        preset={preset}
        presets={store.presets}
        interaction={interaction}
        reportsPanelOpen={panels.reportsPanelOpen}
        unreadReportsCount={unreadReportsCount}
        onCloseSettings={actions.closeSettings}
        onToggleSidebar={panels.toggleSidebar}
        onToggleAgentSidebar={panels.toggleAgentSidebar}
        onSearch={panels.openSidebarSearch}
        onSelectTask={store.setSelectedTaskId}
        onNewTask={dialogs.openTask}
        onRecruitRoot={dialogs.setRecruitRootTask}
        onSetTaskPinned={actions.setTaskPinned}
        settingsGearRef={settings.settingsGearRef}
        onToggleSettings={settings.toggleSettings}
        onRenameTask={dialogs.setRenameTaskId}
        onArchiveTask={(id) => void actions.setTaskArchived(id, true)}
        onDeleteTask={dialogs.setDeleteTaskId}
        onMoveTask={dialogs.setMoveTaskId}
        onToggleReports={panels.toggleReportsPanel}
        onOpenNodeSettings={dialogs.setNodeSettingsNode}
        onOpenNodeHistory={dialogs.setHistoryNode}
        onOpenNodeNative={dialogs.setNativeNode}
        onHandoffNode={dialogs.setHandoffNode}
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
