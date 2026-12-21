import { memo, useCallback, useMemo } from 'react'
import type { AgentNode, CommandPreset, Task } from '../../../shared/types.ts'
import type { useWorkspacePanels } from '../hooks/useWorkspacePanels.ts'
import { getReportsStageSpacerWidth } from '../reports-layout.ts'
import { mergeProjectReports, type UserReport } from '../reports-types.ts'
import { ReportsPanel } from './ReportsPanel.tsx'

interface ReportsStagePanelProps {
  task: Task
  overlayOnTop: boolean
  visible: boolean
  panels: ReturnType<typeof useWorkspacePanels>
  nodes: AgentNode[]
  allNodes: AgentNode[]
  projectTasks: Task[]
  presets: CommandPreset[]
  reports: UserReport[]
  reportsByTask: Readonly<Record<string, UserReport[]>>
  reportsLoading: boolean
  reportsLoadingByTask: Readonly<Record<string, boolean>>
  onSelectTask: (taskId: string) => void
  onSelectNode: (nodeId: string) => void
  onDeleteReport: (reportId: string) => Promise<void>
  onMarkReportsRead: (taskId: string, readAt: number) => void
  onFlushReportsRead: () => void
  onOpenLink: (url: string) => void
}

export const ReportsStagePanel = memo(function ReportsStagePanel({
  task,
  overlayOnTop,
  visible,
  panels,
  nodes,
  allNodes,
  projectTasks,
  presets,
  reports,
  reportsByTask,
  reportsLoading,
  reportsLoadingByTask,
  onSelectTask,
  onSelectNode,
  onDeleteReport,
  onMarkReportsRead,
  onFlushReportsRead,
  onOpenLink,
}: ReportsStagePanelProps) {
  const {
    reportsPanel,
    reportsPanelOpen,
    reportsOverlayOpen,
    enterReportsOverlay,
    exitReportsOverlay,
    reportsScope,
    setReportsScope,
    reportsLastReadByTask,
  } = panels
  const isProjectScope = reportsScope === 'project'
  const projectTaskIds = useMemo(() => projectTasks.map((t) => t.id), [projectTasks])
  const taskNamesById = useMemo(
    () => new Map(projectTasks.map((t) => [t.id, t.name])),
    [projectTasks]
  )
  const visibleReports = useMemo(
    () => (isProjectScope ? mergeProjectReports(reportsByTask, projectTaskIds) : reports),
    [isProjectScope, reportsByTask, projectTaskIds, reports]
  )
  const visibleLoading = isProjectScope
    ? projectTaskIds.some((id) => reportsLoadingByTask[id])
    : reportsLoading
  const spacerWidth = getReportsStageSpacerWidth(
    reportsPanelOpen,
    reportsOverlayOpen ? 'overlay' : 'docked',
    reportsPanel.dockedWidth
  )
  const handleSelectReportTask = useCallback(
    (targetTaskId: string, nodeId: string) => {
      onSelectTask(targetTaskId)
      onSelectNode(nodeId)
    },
    [onSelectTask, onSelectNode]
  )

  return (
    <>
      {spacerWidth > 0 && (
        <div
          data-testid="reports-stage-spacer"
          aria-hidden="true"
          className="shrink-0"
          style={{ width: spacerWidth }}
        />
      )}

      {reportsPanelOpen && (
        <ReportsPanel
          taskId={task.id}
          projectId={task.project_id}
          scope={reportsScope}
          reports={visibleReports}
          nodes={isProjectScope ? allNodes : nodes}
          presets={presets}
          taskNamesById={taskNamesById}
          loading={visibleLoading && visibleReports.length === 0}
          width={reportsPanel.width}
          minWidth={reportsPanel.min}
          maxWidth={reportsPanel.max}
          overlay={reportsOverlayOpen}
          overlayOnTop={overlayOnTop}
          covered={panels.reportsCovered}
          visible={visible && !panels.reportsCovered}
          resizing={reportsPanel.resizing}
          onScopeChange={setReportsScope}
          onResizeStart={reportsPanel.startResize}
          onWidthChange={reportsPanel.setWidth}
          onResetWidth={reportsPanel.resetWidth}
          onToggleOverlay={reportsOverlayOpen ? exitReportsOverlay : enterReportsOverlay}
          reportsLastReadByTask={reportsLastReadByTask}
          onSelectReportTask={handleSelectReportTask}
          onDeleteReport={onDeleteReport}
          onMarkReportsRead={onMarkReportsRead}
          onFlushReportsRead={onFlushReportsRead}
          onOpenLink={onOpenLink}
        />
      )}
    </>
  )
})
