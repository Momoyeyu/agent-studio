import { ArrowDown, Maximize2, Minimize2, PanelRightClose } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { Badge, Button, ConfirmDialog, cn, IconButton, ResizeHandle, SegmentedControl } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import {
  useRelativeClock,
  useReportSenders,
  useReportsAutoScroll,
} from '../hooks/useReportsPanelData.ts'
import { REPORTS_OVERLAY_MAX_WIDTH, REPORTS_OVERLAY_READING_COLUMN } from '../reports-layout.ts'
import {
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  type ReportsScope,
  type UserReport,
} from '../reports-types.ts'
import { ReportCard, type ReportSender, ReportsEmptyState } from './ReportCard.tsx'
import { shouldRestoreReportsOverlayOnEscape } from './workspace-shortcuts.ts'

export interface ReportsPanelProps {
  taskId: string
  scope: ReportsScope
  reports: UserReport[]
  nodes: AgentNode[]
  presets: CommandPreset[]
  taskNamesById: ReadonlyMap<string, string>
  loading: boolean
  width: number
  overlay: boolean
  resizing: boolean
  onScopeChange: (scope: ReportsScope) => void
  onResizeStart: (event: React.PointerEvent<HTMLDivElement>) => void
  onWidthChange: (width: number) => void
  onResetWidth: () => void
  onToggleOverlay: () => void
  onExitOverlay: () => void
  onCollapse: () => void
  onSelectReportTask: (taskId: string, nodeId: string) => void
  onDeleteReport: (reportId: string) => Promise<void>
  onOpenLink: (url: string) => void
}

const SCOPE_OPTIONS = [
  { value: 'task', label: '当前任务' },
  { value: 'project', label: '整个项目' },
]

type ReportsPanelHeaderProps = Pick<
  ReportsPanelProps,
  'reports' | 'overlay' | 'scope' | 'onScopeChange' | 'onToggleOverlay' | 'onCollapse'
>

const ReportsPanelHeader = ({
  reports,
  overlay,
  scope,
  onScopeChange,
  onToggleOverlay,
  onCollapse,
}: ReportsPanelHeaderProps) => (
  <>
    <div className="flex h-[42px] shrink-0 items-center justify-between gap-2 border-b border-line px-3 select-none">
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-[13px] font-semibold text-ink">关键汇报</span>
        {reports.length > 0 && (
          <Badge size="sm" className="px-1.5">
            {reports.length}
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
        <IconButton
          size="xs"
          tooltip="收起汇报面板"
          tooltipSide="bottom"
          aria-label="收起汇报面板"
          onClick={onCollapse}
        >
          <PanelRightClose />
        </IconButton>
      </div>
    </div>

    <div className="shrink-0 border-b border-line px-3 py-1.5 select-none">
      <SegmentedControl
        size="sm"
        aria-label="汇报范围"
        options={SCOPE_OPTIONS}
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
  | 'presets'
  | 'taskNamesById'
  | 'scope'
  | 'overlay'
  | 'onSelectReportTask'
  | 'onOpenLink'
> & {
  now: number
  sendersById: ReadonlyMap<string, ReportSender>
  scrollRef: React.RefObject<HTMLDivElement | null>
  onScroll: () => void
  onDelete: (report: UserReport) => void
}

const ReportsList = ({
  reports,
  presets,
  taskNamesById,
  scope,
  overlay,
  onSelectReportTask,
  onOpenLink,
  now,
  sendersById,
  scrollRef,
  onScroll,
  onDelete,
}: ReportsListProps) => (
  <div
    ref={scrollRef}
    onScroll={onScroll}
    className="as-scroll h-full cursor-text overflow-y-auto px-3 py-3 select-text"
  >
    <div
      className="mx-auto w-full space-y-2.5"
      style={overlay ? { maxWidth: REPORTS_OVERLAY_READING_COLUMN } : undefined}
    >
      {reports.map((userReport) => (
        <ReportCard
          key={userReport.id}
          userReport={userReport}
          sender={sendersById.get(userReport.node_id)}
          presets={presets}
          now={now}
          taskName={scope === 'project' ? taskNamesById.get(userReport.task_id) : undefined}
          onSelectTask={
            scope === 'project'
              ? () => onSelectReportTask(userReport.task_id, userReport.node_id)
              : undefined
          }
          onOpenLink={onOpenLink}
          onDelete={onDelete}
        />
      ))}
    </div>
  </div>
)

const useReportsOverlayEscape = (overlay: boolean, onExitOverlay: () => void) => {
  useEffect(() => {
    if (!overlay) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return
      if (!shouldRestoreReportsOverlayOnEscape(event, event.target)) return
      event.preventDefault()
      onExitOverlay()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [overlay, onExitOverlay])
}

export const ReportsPanel = memo(function ReportsPanel({
  taskId,
  scope,
  reports,
  nodes,
  presets,
  taskNamesById,
  loading,
  width,
  overlay,
  resizing,
  onScopeChange,
  onResizeStart,
  onWidthChange,
  onResetWidth,
  onToggleOverlay,
  onExitOverlay,
  onCollapse,
  onSelectReportTask,
  onDeleteReport,
  onOpenLink,
}: ReportsPanelProps) {
  const [pendingDeleteReport, setPendingDeleteReport] = useState<UserReport | null>(null)
  const sendersById = useReportSenders(nodes)
  const now = useRelativeClock(reports)
  const lastReport = reports[reports.length - 1]
  const lastReportKey = lastReport ? `${lastReport.id}:${lastReport.created_at}` : null
  const viewKey = scope === 'project' ? 'project' : taskId
  const { scrollRef, hasNewBelow, scrollToBottom, handleScroll } = useReportsAutoScroll(
    viewKey,
    loading,
    lastReportKey
  )

  useReportsOverlayEscape(overlay, onExitOverlay)

  return (
    <aside
      id="task-reports-panel"
      aria-label="关键汇报"
      data-reports-mode={overlay ? 'overlay' : 'docked'}
      className={cn(
        'flex flex-col border-l border-line bg-panel',
        overlay ? 'absolute inset-y-0 right-0 z-30 shadow-modal' : 'relative shrink-0'
      )}
      style={{ width }}
    >
      <ReportsPanelHeader
        reports={reports}
        overlay={overlay}
        scope={scope}
        onScopeChange={onScopeChange}
        onToggleOverlay={onToggleOverlay}
        onCollapse={onCollapse}
      />

      <div className="relative min-h-0 flex-1">
        {reports.length === 0 ? (
          <ReportsEmptyState loading={loading} scope={scope} />
        ) : (
          <>
            <ReportsList
              reports={reports}
              presets={presets}
              taskNamesById={taskNamesById}
              scope={scope}
              overlay={overlay}
              onSelectReportTask={onSelectReportTask}
              onOpenLink={onOpenLink}
              now={now}
              sendersById={sendersById}
              scrollRef={scrollRef}
              onScroll={handleScroll}
              onDelete={setPendingDeleteReport}
            />
            {hasNewBelow && (
              <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
                <Button
                  size="sm"
                  variant="secondary"
                  className="pointer-events-auto h-7 gap-1.5 rounded-full px-3 text-[12px] shadow-popover"
                  onClick={() => scrollToBottom('smooth')}
                >
                  <ArrowDown />
                  新汇报
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <ResizeHandle
        side="left"
        label={overlay ? '调整宽抽屉宽度（拖回窄处还原停靠）' : '调整汇报面板宽度（拖宽展开阅读）'}
        value={width}
        min={REPORTS_PANEL_MIN_WIDTH}
        max={overlay ? Math.max(width, REPORTS_OVERLAY_MAX_WIDTH) : REPORTS_PANEL_MAX_WIDTH}
        resizing={resizing}
        onResizeStart={onResizeStart}
        onChange={onWidthChange}
        onReset={onResetWidth}
      />

      {pendingDeleteReport && (
        <ConfirmDialog
          title="删除汇报"
          description={`确定删除来自 ${pendingDeleteReport.node_name || 'Agent'} 的这条汇报吗？删除后不可恢复。`}
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setPendingDeleteReport(null)}
          onConfirm={() => onDeleteReport(pendingDeleteReport.id)}
        />
      )}
    </aside>
  )
})
