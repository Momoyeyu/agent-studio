import { memo } from 'react'
import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  RecoveryStatus,
  Task,
} from '../../../shared/types.ts'
import { useWorkspaceDrawerEscape } from '../hooks/useWorkspaceDrawers.ts'
import type { useWorkspacePanels } from '../hooks/useWorkspacePanels.ts'
import type { UserReport } from '../reports-types.ts'
import { closeDiffDrawer } from '../store-diff.ts'
import { resolveTaskLegacyRoot } from '../task-storage-path.ts'
import { ReportsStagePanel } from './ReportsStagePanel.tsx'
import { WorkspaceStage } from './WorkspaceStage.tsx'

interface WorkspaceBodyProps {
  settingsOpen: boolean
  panels: ReturnType<typeof useWorkspacePanels>
  nodes: AgentNode[]
  allNodes: AgentNode[]
  projectTasks: Task[]
  presets: CommandPreset[]
  recoveryStatus: RecoveryStatus | null
  kernelBootId: string | null
  project: Project | null
  task: Task | null
  node: AgentNode | null
  rootNode: AgentNode | null
  handoff: NodeHandoffState | undefined
  interaction: NodeInteractionState | undefined
  retryingHandoffNodeId: string | null
  error: string | null
  ready: boolean
  reports: UserReport[]
  reportsByTask: Readonly<Record<string, UserReport[]>>
  reportsLoading: boolean
  reportsLoadingByTask: Readonly<Record<string, boolean>>
  onSelectTask: (taskId: string) => void
  onSelectNode: (nodeId: string) => void
  onRetryHandoff: (node: AgentNode) => void
  onRecruitRoot: () => void
  onShowHandoffDetail: (nodeId: string) => void
  onNewProject: () => void
  onNewTask: () => void
  onError: (err: unknown) => void
  onDeleteReport: (reportId: string) => Promise<void>
  onMarkReportsRead: (taskId: string, readAt: number) => void
  onFlushReportsRead: () => void
  onOpenReportLink: (url: string) => void
  onTerminalData: Parameters<typeof WorkspaceStage>[0]['onTerminalData']
  onNodeLifecycle: Parameters<typeof WorkspaceStage>[0]['onNodeLifecycle']
}

export const WorkspaceBody = memo(function WorkspaceBody({
  settingsOpen,
  panels,
  nodes,
  allNodes,
  projectTasks,
  presets,
  recoveryStatus,
  kernelBootId,
  project,
  task,
  node,
  rootNode,
  handoff,
  interaction,
  retryingHandoffNodeId,
  error,
  ready,
  reports,
  reportsByTask,
  reportsLoading,
  reportsLoadingByTask,
  onSelectTask,
  onSelectNode,
  onRetryHandoff,
  onRecruitRoot,
  onShowHandoffDetail,
  onNewProject,
  onNewTask,
  onError,
  onDeleteReport,
  onMarkReportsRead,
  onFlushReportsRead,
  onOpenReportLink,
  onTerminalData,
  onNodeLifecycle,
}: WorkspaceBodyProps) {
  const topDrawer = settingsOpen ? null : panels.topDrawer
  useWorkspaceDrawerEscape(topDrawer, closeDiffDrawer, panels.exitReportsOverlay)
  return (
    <div className="flex min-h-0 min-w-0 flex-1" hidden={settingsOpen} inert={settingsOpen}>
      <div ref={panels.stageRef} data-stage-region className="relative flex min-w-0 flex-1">
        <WorkspaceStage
          visible={!settingsOpen}
          diffLayout={panels.diffLayout}
          diffOnTop={topDrawer === 'diff'}
          node={node}
          nodes={nodes}
          handoff={handoff}
          interaction={interaction}
          presets={presets}
          recoveryStatus={recoveryStatus}
          kernelBootId={kernelBootId}
          projectRootDir={resolveTaskLegacyRoot(task, project)}
          taskStorageDir={task?.storage_dir}
          retryingHandoff={node ? retryingHandoffNodeId === node.id : false}
          error={error}
          ready={ready}
          hasProject={Boolean(project)}
          hasTask={Boolean(task)}
          hasRootNode={Boolean(rootNode)}
          onSelectNode={onSelectNode}
          onShowHandoffDetail={onShowHandoffDetail}
          onRetryHandoff={onRetryHandoff}
          onError={onError}
          onNewProject={onNewProject}
          onNewTask={onNewTask}
          onRecruitRoot={onRecruitRoot}
          onTerminalData={onTerminalData}
          onNodeLifecycle={onNodeLifecycle}
        />

        {task && (
          <ReportsStagePanel
            overlayOnTop={topDrawer === 'reports'}
            visible={!settingsOpen}
            task={task}
            panels={panels}
            nodes={nodes}
            allNodes={allNodes}
            projectTasks={projectTasks}
            presets={presets}
            reports={reports}
            reportsByTask={reportsByTask}
            reportsLoading={reportsLoading}
            reportsLoadingByTask={reportsLoadingByTask}
            onSelectTask={onSelectTask}
            onSelectNode={onSelectNode}
            onDeleteReport={onDeleteReport}
            onMarkReportsRead={onMarkReportsRead}
            onFlushReportsRead={onFlushReportsRead}
            onOpenLink={onOpenReportLink}
          />
        )}
      </div>
    </div>
  )
})
