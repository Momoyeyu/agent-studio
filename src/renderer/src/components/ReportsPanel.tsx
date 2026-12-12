import { ArrowDown, PanelRightClose } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, ConfirmDialog, IconButton, ResizeHandle } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import {
  formatReportTimestamp,
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  type UserReport,
} from '../reports-types.ts'
import { ReportCard, type ReportSender, ReportsEmptyState } from './ReportCard.tsx'

export interface ReportsPanelProps {
  taskId: string
  reports: UserReport[]
  nodes: AgentNode[]
  presets: CommandPreset[]
  loading: boolean
  width: number
  resizing: boolean
  onResizeStart: (event: React.PointerEvent<HTMLDivElement>) => void
  onWidthChange: (width: number) => void
  onResetWidth: () => void
  onCollapse: () => void
  onDeleteReport: (reportId: string) => Promise<void>
  onOpenLink: (url: string) => void
}

const toSender = (node: AgentNode): ReportSender => ({
  name: node.name,
  role: node.role,
  presetId: node.preset_id,
  startupCommand: node.startup_command,
})

const isSameSender = (a: ReportSender, b: ReportSender) =>
  a.name === b.name &&
  a.role === b.role &&
  a.presetId === b.presetId &&
  a.startupCommand === b.startupCommand

// Keep sender identities stable across status/unread flips so memoized ReportCards skip re-parsing.
const useReportSenders = (nodes: AgentNode[]) => {
  const cacheRef = useRef(new Map<string, ReportSender>())
  return useMemo(() => {
    const prev = cacheRef.current
    const next = new Map<string, ReportSender>()
    for (const node of nodes) {
      const candidate = toSender(node)
      const existing = prev.get(node.id)
      next.set(node.id, existing && isSameSender(existing, candidate) ? existing : candidate)
    }
    cacheRef.current = next
    return next
  }, [nodes])
}

const hasSameRelativeLabels = (reports: UserReport[], prevNow: number, nextNow: number) =>
  reports.every(
    (report) =>
      formatReportTimestamp(report.created_at, prevNow).relative ===
      formatReportTimestamp(report.created_at, nextNow).relative
  )

const useRelativeClock = (reports: UserReport[]) => {
  const [clock, setClock] = useState(() => ({ reports, now: Date.now() }))
  if (clock.reports !== reports) {
    setClock({ reports, now: Date.now() })
  }
  const hasReports = reports.length > 0
  useEffect(() => {
    if (!hasReports) return
    const syncNow = () => {
      if (document.visibilityState !== 'visible') return
      const nextNow = Date.now()
      setClock((prev) =>
        hasSameRelativeLabels(prev.reports, prev.now, nextNow) ? prev : { ...prev, now: nextNow }
      )
    }
    const timer = window.setInterval(syncNow, 30_000)
    window.addEventListener('focus', syncNow)
    document.addEventListener('visibilitychange', syncNow)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', syncNow)
      document.removeEventListener('visibilitychange', syncNow)
    }
  }, [hasReports])
  return clock.now
}

const useReportsAutoScroll = (taskId: string, loading: boolean, lastReportKey: string | null) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const prevTaskIdRef = useRef(taskId)
  const prevLastKeyRef = useRef<string | null>(null)
  const [hasNewBelow, setHasNewBelow] = useState(false)

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior })
    stickToBottomRef.current = true
    setHasNewBelow(false)
  }, [])

  useLayoutEffect(() => {
    const taskChanged = prevTaskIdRef.current !== taskId
    if (taskChanged) {
      prevTaskIdRef.current = taskId
      stickToBottomRef.current = true
      setHasNewBelow(false)
    }
    if (loading) return

    const isInitialPaint = prevLastKeyRef.current === null
    const hasReportChanged = prevLastKeyRef.current !== lastReportKey
    prevLastKeyRef.current = lastReportKey
    if (!lastReportKey) return

    if (taskChanged || stickToBottomRef.current) {
      scrollToBottom(taskChanged || isInitialPaint ? 'auto' : 'smooth')
    } else if (hasReportChanged) {
      setHasNewBelow(true)
    }
  }, [taskId, loading, lastReportKey, scrollToBottom])

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stickToBottomRef.current = nearBottom
    if (nearBottom) setHasNewBelow(false)
  }

  return { scrollRef, hasNewBelow, scrollToBottom, handleScroll }
}

export const ReportsPanel = memo(function ReportsPanel({
  taskId,
  reports,
  nodes,
  presets,
  loading,
  width,
  resizing,
  onResizeStart,
  onWidthChange,
  onResetWidth,
  onCollapse,
  onDeleteReport,
  onOpenLink,
}: ReportsPanelProps) {
  const [pendingDeleteReport, setPendingDeleteReport] = useState<UserReport | null>(null)
  const sendersById = useReportSenders(nodes)
  const now = useRelativeClock(reports)
  const lastReport = reports[reports.length - 1]
  const lastReportKey = lastReport ? `${lastReport.id}:${lastReport.created_at}` : null
  const { scrollRef, hasNewBelow, scrollToBottom, handleScroll } = useReportsAutoScroll(
    taskId,
    loading,
    lastReportKey
  )

  return (
    <aside
      id="task-reports-panel"
      aria-label="关键汇报"
      className="relative flex shrink-0 flex-col border-l border-line bg-panel"
      style={{ width }}
    >
      <div className="flex h-[42px] shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-ink">关键汇报</span>
          {reports.length > 0 && (
            <Badge size="sm" className="px-1.5">
              {reports.length}
            </Badge>
          )}
        </div>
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

      <div className="relative min-h-0 flex-1">
        {reports.length === 0 ? (
          <ReportsEmptyState loading={loading} />
        ) : (
          <>
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              className="as-scroll h-full overflow-y-auto px-3 py-3"
            >
              <div className="space-y-2.5">
                {reports.map((userReport) => (
                  <ReportCard
                    key={userReport.id}
                    userReport={userReport}
                    sender={sendersById.get(userReport.node_id)}
                    presets={presets}
                    now={now}
                    onOpenLink={onOpenLink}
                    onDelete={setPendingDeleteReport}
                  />
                ))}
              </div>
            </div>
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
        label="调整汇报面板宽度"
        value={width}
        min={REPORTS_PANEL_MIN_WIDTH}
        max={REPORTS_PANEL_MAX_WIDTH}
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
