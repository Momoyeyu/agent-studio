import { ArrowDown, Maximize2, Minimize2 } from 'lucide-react'
import { memo, useState } from 'react'
import { Badge, Button, ConfirmDialog, cn, IconButton, ResizeHandle, SegmentedControl } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import {
  useRelativeClock,
  useReportSenders,
  useUnreadReportDivider,
} from '../hooks/useReportsPanelData.ts'
import { useReportsViewport } from '../hooks/useReportsViewport.ts'
import { useWorkspaceDrawerFocus } from '../hooks/useWorkspaceDrawers.ts'
import { REPORTS_OVERLAY_READING_COLUMN } from '../reports-layout.ts'
import {
  isReportUnread,
  type ReportsScope,
  resolveReportNodeName,
  type UserReport,
} from '../reports-types.ts'
import { ReportCard, ReportsEmptyState } from './ReportCard.tsx'

export interface ReportsPanelProps {
  taskId: string
  projectId: string | null
  scope: ReportsScope
  reports: UserReport[]
  nodes: AgentNode[]
  presets: CommandPreset[]
  taskNamesById: ReadonlyMap<string, string>
  loading: boolean
  width: number
  minWidth: number
  maxWidth: number
  overlay: boolean
  overlayOnTop: boolean
  covered: boolean
  visible: boolean
  resizing: boolean
  reportsLastReadByTask: Readonly<Record<string, number | null>>
  onScopeChange: (scope: ReportsScope) => void
  onResizeStart: (event: React.PointerEvent<HTMLDivElement>) => void
  onWidthChange: (width: number) => void
  onResetWidth: () => void
  onToggleOverlay: () => void
  onSelectReportTask: (taskId: string, nodeId: string) => void
  onDeleteReport: (reportId: string) => Promise<void>
  onMarkReportsRead: (taskId: string, readAt: number) => void
  onFlushReportsRead: () => void
  onOpenLink: (url: string) => void
}

type ReportsPanelHeaderProps = Pick<
  ReportsPanelProps,
  'overlay' | 'scope' | 'projectId' | 'onScopeChange' | 'onToggleOverlay'
> & { unreadCount: number }

const ReportsPanelHeader = ({
  unreadCount,
  overlay,
  scope,
  projectId,
  onScopeChange,
  onToggleOverlay,
}: ReportsPanelHeaderProps) => (
  <>
    <div className="flex h-[42px] shrink-0 items-center justify-between gap-2 border-b border-line px-3 select-none">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-[13px] font-semibold text-ink">关键汇报</span>
        {unreadCount > 0 && (
          <Badge size="sm" className="px-1.5" aria-label={`${unreadCount} 条未读汇报`}>
            {unreadCount}
          </Badge>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <IconButton
          size="xs"
          active={overlay}
          tooltip={overlay ? '还原停靠（Esc）' : '展开为宽抽屉阅读'}
          tooltipSide="bottom"
          aria-label={overlay ? '还原停靠' : '展开为宽抽屉阅读'}
          onClick={onToggleOverlay}
        >
          {overlay ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
      </div>
    </div>

    <div className="shrink-0 border-b border-line px-3 py-1.5 select-none">
      <SegmentedControl
        size="sm"
        aria-label="汇报范围"
        options={[
          { value: 'task', label: '当前任务' },
          { value: 'project', label: projectId === null ? '独立任务' : '整个项目' },
        ]}
        value={scope}
        onChange={(value) => onScopeChange(value === 'project' ? 'project' : 'task')}
        className="min-h-[28px] p-0.5"
      />
    </div>
  </>
)

type ReportsListProps = Pick<
  ReportsPanelProps,
  | 'reports'
  | 'nodes'
  | 'presets'
  | 'taskNamesById'
  | 'scope'
  | 'overlay'
  | 'onSelectReportTask'
  | 'onOpenLink'
> & {
  firstUnreadId: string | null
  scrollRef: React.RefObject<HTMLElement | null>
  onScroll: () => void
  onWheel: React.WheelEventHandler<HTMLElement>
  onKeyDown: React.KeyboardEventHandler<HTMLElement>
  onDelete: (report: UserReport) => void
}

const ReportsList = ({
  reports,
  nodes,
  presets,
  taskNamesById,
  scope,
  overlay,
  onSelectReportTask,
  onOpenLink,
  firstUnreadId,
  scrollRef,
  onScroll,
  onWheel,
  onKeyDown,
  onDelete,
}: ReportsListProps) => {
  const sendersById = useReportSenders(nodes)
  const now = useRelativeClock(reports)

  return (
    <section
      ref={scrollRef}
      aria-label="汇报列表"
      onScroll={onScroll}
      onWheel={onWheel}
      onKeyDown={onKeyDown}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need to reach this native scroll region.
      tabIndex={0}
      className="as-scroll h-full cursor-text overflow-y-auto px-3 py-3 select-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring"
    >
      <div
        className="as-reading-column mx-auto w-full gap-2.5"
        style={overlay ? { maxWidth: REPORTS_OVERLAY_READING_COLUMN } : undefined}
      >
        {reports.map((userReport) => (
          <div key={userReport.id} data-report-id={userReport.id} className="space-y-2.5">
            {userReport.id === firstUnreadId && (
              <div
                data-reports-unread-divider="true"
                className="flex items-center gap-2 border-t border-dashed border-line-strong pt-2 select-none"
              >
                <span className="text-[11px] text-muted">新汇报</span>
              </div>
            )}
            <ReportCard
              userReport={userReport}
              sender={sendersById.get(userReport.node_id)}
              presets={presets}
              now={now}
              taskName={scope === 'project' ? taskNamesById.get(userReport.task_id) : undefined}
              onSelectTask={scope === 'project' ? onSelectReportTask : undefined}
              onOpenLink={onOpenLink}
              onDelete={onDelete}
            />
          </div>
        ))}
      </div>
    </section>
  )
}

const ReportsJumpButton = ({ count, onClick }: { count: number; onClick: () => void }) => (
  <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
    <Button
      size="sm"
      variant="secondary"
      className="pointer-events-auto h-7 gap-1.5 rounded-full px-3 text-[12px] shadow-popover"
      onClick={onClick}
    >
      <ArrowDown />
      {count} 条新汇报
    </Button>
  </div>
)

export const ReportsPanel = memo(function ReportsPanel({
  taskId,
  projectId,
  scope,
  reports,
  nodes,
  presets,
  taskNamesById,
  loading,
  width,
  minWidth,
  maxWidth,
  overlay,
  overlayOnTop,
  covered,
  visible,
  resizing,
  reportsLastReadByTask,
  onScopeChange,
  onResizeStart,
  onWidthChange,
  onResetWidth,
  onToggleOverlay,
  onSelectReportTask,
  onDeleteReport,
  onMarkReportsRead,
  onFlushReportsRead,
  onOpenLink,
}: ReportsPanelProps) {
  const [pendingDeleteReport, setPendingDeleteReport] = useState<UserReport | null>(null)
  const viewKey = `${scope}:${projectId}:${taskId}`
  const firstUnreadId = useUnreadReportDivider(reports, viewKey, reportsLastReadByTask)
  const unreadCount = reports.reduce(
    (count, report) => count + Number(isReportUnread(report, reportsLastReadByTask)),
    0
  )
  const { scrollRef, unreadBelow, scrollToBottom, handleScroll, handleWheel, handleKeyDown } =
    useReportsViewport({
      viewKey,
      visible: visible && !pendingDeleteReport,
      overlay,
      reports,
      firstUnreadId,
      lastReadByTask: reportsLastReadByTask,
      onMarkRead: onMarkReportsRead,
      onFlushRead: onFlushReportsRead,
    })

  const panelRef = useWorkspaceDrawerFocus(overlayOnTop)

  return (
    <aside
      ref={panelRef}
      id="task-reports-panel"
      aria-label="关键汇报"
      tabIndex={overlay ? -1 : undefined}
      inert={covered}
      data-reports-mode={overlay ? 'overlay' : 'docked'}
      className={cn(
        '@container/reports flex max-w-full flex-col border-l border-line bg-panel focus:outline-none',
        overlay ? 'absolute inset-y-0 right-0 shadow-modal' : 'relative shrink-0',
        overlay && (overlayOnTop ? 'z-40' : 'z-30')
      )}
      style={{ width }}
    >
      <ReportsPanelHeader
        unreadCount={unreadCount}
        overlay={overlay}
        scope={scope}
        projectId={projectId}
        onScopeChange={onScopeChange}
        onToggleOverlay={onToggleOverlay}
      />

      <div className="relative min-h-0 flex-1">
        {reports.length === 0 ? (
          <ReportsEmptyState loading={loading} scope={scope} independent={projectId === null} />
        ) : (
          <>
            <ReportsList
              reports={reports}
              nodes={nodes}
              presets={presets}
              taskNamesById={taskNamesById}
              scope={scope}
              overlay={overlay}
              onSelectReportTask={onSelectReportTask}
              onOpenLink={onOpenLink}
              firstUnreadId={firstUnreadId}
              scrollRef={scrollRef}
              onScroll={handleScroll}
              onWheel={handleWheel}
              onKeyDown={handleKeyDown}
              onDelete={setPendingDeleteReport}
            />
            {unreadBelow > 0 && <ReportsJumpButton count={unreadBelow} onClick={scrollToBottom} />}
          </>
        )}
      </div>

      <ResizeHandle
        side="left"
        label={overlay ? '调整宽抽屉宽度（拖回窄处还原停靠）' : '调整汇报面板宽度'}
        value={width}
        min={minWidth}
        max={maxWidth}
        resizing={resizing}
        onResizeStart={onResizeStart}
        onChange={onWidthChange}
        onReset={onResetWidth}
      />

      {pendingDeleteReport && (
        <ConfirmDialog
          title="删除汇报"
          description={`确定删除来自 ${resolveReportNodeName(pendingDeleteReport, nodes.find((node) => node.id === pendingDeleteReport.node_id)?.name)} 的这条汇报吗？删除后不可恢复。`}
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setPendingDeleteReport(null)}
          onConfirm={() => onDeleteReport(pendingDeleteReport.id)}
        />
      )}
    </aside>
  )
})
