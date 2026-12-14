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
import type { useWorkspacePanels } from '../hooks/useWorkspacePanels.ts'
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, type UserReport } from '../reports-types.ts'
import { AgentSidebar } from './AgentSidebar.tsx'
import { ReportsPanel } from './ReportsPanel.tsx'
import { WorkspaceStage } from './WorkspaceStage.tsx'

interface WorkspaceBodyProps {
  settingsOpen: boolean
  panels: ReturnType<typeof useWorkspacePanels>
  nodes: AgentNode[]
  presets: CommandPreset[]
  recoveryStatus: RecoveryStatus | null
  kernelBootId: string | null
  interactionsByNode: Record<string, NodeInteractionState>
  selectedNodeId: string | null
  project: Project | null
  task: Task | null
  node: AgentNode | null
  rootNode: AgentNode | null
  handoff: NodeHandoffState | undefined
  interaction: NodeInteractionState | undefined
  startingNodeId: string | null
  retryingHandoffNodeId: string | null
  error: string | null
  ready: boolean
  reports: UserReport[]
  reportsLoading: boolean
  onSelectNode: (nodeId: string) => void
  onStartNode: (node: AgentNode) => void
  onRetryHandoff: (node: AgentNode) => void
  onRecruitNode: (node: AgentNode) => void
  onRecruitRoot: () => void
  onHandoffNode: (node: AgentNode) => void
  onDeleteNode: (node: AgentNode) => void
  onShowHandoffDetail: (nodeId: string) => void
  onNewProject: () => void
  onNewTask: () => void
  onError: (err: unknown) => void
  onDeleteReport: (reportId: string) => Promise<void>
  onOpenReportLink: (url: string) => void
  onTerminalData: Parameters<typeof WorkspaceStage>[0]['onTerminalData']
  onNodeLifecycle: Parameters<typeof WorkspaceStage>[0]['onNodeLifecycle']
}

export const WorkspaceBody = memo(function WorkspaceBody({
  settingsOpen,
  panels,
  nodes,
  presets,
  recoveryStatus,
  kernelBootId,
  interactionsByNode,
  selectedNodeId,
  project,
  task,
  node,
  rootNode,
  handoff,
  interaction,
  startingNodeId,
  retryingHandoffNodeId,
  error,
  ready,
  reports,
  reportsLoading,
  onSelectNode,
  onStartNode,
  onRetryHandoff,
  onRecruitNode,
  onRecruitRoot,
  onHandoffNode,
  onDeleteNode,
  onShowHandoffDetail,
  onNewProject,
  onNewTask,
  onError,
  onDeleteReport,
  onOpenReportLink,
  onTerminalData,
  onNodeLifecycle,
}: WorkspaceBodyProps) {
  const { sidebar, reportsPanel, reportsPanelOpen, collapseReportsPanel } = panels
  return (
    <div className="flex min-h-0 min-w-0 flex-1" hidden={settingsOpen} inert={settingsOpen}>
      <AgentSidebar
        nodes={nodes}
        presets={presets}
        interactionsByNode={interactionsByNode}
        selectedNodeId={selectedNodeId}
        project={project}
        task={task}
        rootNode={rootNode}
        panel={sidebar}
        minWidth={SIDEBAR_MIN_WIDTH}
        maxWidth={SIDEBAR_MAX_WIDTH}
        onSelectNode={onSelectNode}
        onStartNode={onStartNode}
        onRecruitNode={onRecruitNode}
        onHandoffNode={onHandoffNode}
        onDeleteNode={onDeleteNode}
        onNewProject={onNewProject}
        onNewTask={onNewTask}
        onError={onError}
      />

      <WorkspaceStage
        node={node}
        handoff={handoff}
        interaction={interaction}
        presets={presets}
        recoveryStatus={recoveryStatus}
        kernelBootId={kernelBootId}
        projectRootDir={project?.root_dir ?? null}
        starting={node ? startingNodeId === node.id : false}
        retryingHandoff={node ? retryingHandoffNodeId === node.id : false}
        error={error}
        ready={ready}
        hasProject={Boolean(project)}
        hasTask={Boolean(task)}
        hasRootNode={Boolean(rootNode)}
        onStartNode={onStartNode}
        onShowHandoffDetail={onShowHandoffDetail}
        onRetryHandoff={onRetryHandoff}
        onError={onError}
        onNewProject={onNewProject}
        onNewTask={onNewTask}
        onRecruitRoot={onRecruitRoot}
        onTerminalData={onTerminalData}
        onNodeLifecycle={onNodeLifecycle}
      />

      {task && reportsPanelOpen && (
        <ReportsPanel
          taskId={task.id}
          reports={reports}
          nodes={nodes}
          presets={presets}
          loading={reportsLoading && reports.length === 0}
          width={reportsPanel.width}
          resizing={reportsPanel.resizing}
          onResizeStart={reportsPanel.startResize}
          onWidthChange={reportsPanel.setWidth}
          onResetWidth={reportsPanel.resetWidth}
          onCollapse={collapseReportsPanel}
          onDeleteReport={onDeleteReport}
          onOpenLink={onOpenReportLink}
        />
      )}
    </div>
  )
})
