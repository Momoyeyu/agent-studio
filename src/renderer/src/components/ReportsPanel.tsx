import { ArrowDown, Check, Copy, MessageSquareText, PanelRightClose, Trash2 } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button, ConfirmDialog, cn, IconButton, Tooltip, useToast } from '@/ui'
import type { AgentNode, CommandPreset, NodeRole } from '../../../shared/types.ts'
import { type MarkdownBlock, type MarkdownInline, parseMarkdown } from '../report-markdown.ts'
import {
  clampReportsPanelWidth,
  formatReportMarkdown,
  formatReportTimestamp,
  REPORTS_PANEL_MAX_WIDTH,
  REPORTS_PANEL_MIN_WIDTH,
  resolveReportNodeRole,
  type UserReport,
} from '../reports-types.ts'
import { CliIcon, RoleBadge } from './icons.tsx'

const REPORT_USAGE_SNIPPET = 'studio report --user --title "结论标题" "关键结果..."'

const InlineContent = ({
  nodes,
  onOpenLink,
}: {
  nodes: MarkdownInline[]
  onOpenLink: (url: string) => void
}) => (
  <>
    {nodes.map((node, index) => {
      const key = `${node.type}:${index}`
      switch (node.type) {
        case 'text':
          return node.text
        case 'code':
          return (
            <code
              key={key}
              className="rounded-[5px] border border-line/70 bg-fill-2 px-1 py-0.5 font-mono text-[0.88em] break-words text-ink"
            >
              {node.text}
            </code>
          )
        case 'strong':
          return (
            <strong key={key} className="font-semibold text-ink">
              <InlineContent nodes={node.children} onOpenLink={onOpenLink} />
            </strong>
          )
        case 'emphasis':
          return (
            <em key={key}>
              <InlineContent nodes={node.children} onOpenLink={onOpenLink} />
            </em>
          )
        case 'strikethrough':
          return (
            <del key={key} className="text-muted line-through">
              <InlineContent nodes={node.children} onOpenLink={onOpenLink} />
            </del>
          )
        case 'link':
          return (
            <a
              key={key}
              href={node.url}
              onClick={(event) => {
                event.preventDefault()
                onOpenLink(node.url)
              }}
              className="cursor-pointer break-all text-accent underline decoration-accent/40 underline-offset-2 transition-colors hover:decoration-accent"
            >
              <InlineContent nodes={node.children} onOpenLink={onOpenLink} />
            </a>
          )
        default:
          return null
      }
    })}
  </>
)

const HEADING_CLASSES: Record<number, string> = {
  1: 'text-[15px] font-semibold tracking-tight text-ink',
  2: 'text-[14px] font-semibold tracking-tight text-ink',
  3: 'text-[13.5px] font-semibold text-ink',
  4: 'text-[13px] font-semibold text-ink',
  5: 'text-[13px] font-semibold text-ink',
  6: 'text-[12.5px] font-semibold text-muted',
}

const BlockContent = ({
  blocks,
  onOpenLink,
  inListItem = false,
}: {
  blocks: MarkdownBlock[]
  onOpenLink: (url: string) => void
  inListItem?: boolean
}) => (
  <>
    {blocks.map((block, index) => {
      const key = `${block.type}:${index}`
      switch (block.type) {
        case 'heading': {
          const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
          return (
            <Tag key={key} className={cn('break-words', HEADING_CLASSES[block.level])}>
              <InlineContent nodes={block.children} onOpenLink={onOpenLink} />
            </Tag>
          )
        }
        case 'paragraph':
          if (inListItem && blocks.length === 1) {
            return <InlineContent key={key} nodes={block.children} onOpenLink={onOpenLink} />
          }
          return (
            <p key={key} className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              <InlineContent nodes={block.children} onOpenLink={onOpenLink} />
            </p>
          )
        case 'code':
          return (
            <div
              key={key}
              className="overflow-hidden rounded-[var(--as-radius-xs)] border border-line bg-app"
            >
              {block.language && (
                <div className="border-b border-line/70 bg-fill-1 px-2.5 py-1 font-mono text-[11px] text-faint">
                  {block.language}
                </div>
              )}
              <pre className="as-scroll overflow-x-auto p-2.5 font-mono text-[12px] leading-relaxed text-ink">
                <code>{block.code}</code>
              </pre>
            </div>
          )
        case 'blockquote':
          return (
            <blockquote
              key={key}
              className="space-y-1.5 border-l-2 border-line-strong pl-3 text-muted"
            >
              <BlockContent blocks={block.children} onOpenLink={onOpenLink} />
            </blockquote>
          )
        case 'list': {
          const Tag = block.ordered ? 'ol' : 'ul'
          return (
            <Tag
              key={key}
              start={block.ordered ? block.start : undefined}
              className={cn(
                'space-y-1 pl-5',
                block.ordered ? 'list-decimal' : 'list-disc',
                'marker:text-muted'
              )}
            >
              {block.items.map((item, itemIndex) => (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: static parsed Markdown list items
                  key={itemIndex}
                  className="pl-0.5 break-words [&_p]:whitespace-pre-wrap"
                >
                  <div className="space-y-1.5">
                    <BlockContent blocks={item} onOpenLink={onOpenLink} inListItem />
                  </div>
                </li>
              ))}
            </Tag>
          )
        }
        case 'table':
          return (
            <div
              key={key}
              className="as-scroll overflow-x-auto rounded-[var(--as-radius-xs)] border border-line"
            >
              <table className="w-full border-collapse text-left text-[12.5px] leading-snug">
                <thead className="bg-fill-2 text-ink">
                  <tr>
                    {block.header.map((cell, cellIndex) => (
                      <th
                        // biome-ignore lint/suspicious/noArrayIndexKey: static Markdown table columns
                        key={cellIndex}
                        style={{ textAlign: block.align[cellIndex] ?? 'left' }}
                        className="border-b border-line px-2.5 py-1.5 font-semibold"
                      >
                        <InlineContent nodes={cell} onOpenLink={onOpenLink} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr
                      // biome-ignore lint/suspicious/noArrayIndexKey: static Markdown table rows
                      key={rowIndex}
                      className="border-b border-line/60 last:border-b-0"
                    >
                      {row.map((cell, cellIndex) => (
                        <td
                          // biome-ignore lint/suspicious/noArrayIndexKey: static Markdown table columns
                          key={cellIndex}
                          style={{ textAlign: block.align[cellIndex] ?? 'left' }}
                          className="px-2.5 py-1.5 align-top text-ink"
                        >
                          <InlineContent nodes={cell} onOpenLink={onOpenLink} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        case 'hr':
          return <hr key={key} className="border-line" />
        default:
          return null
      }
    })}
  </>
)

const ReportCard = memo(function ReportCard({
  report,
  node,
  presets,
  now,
  onOpenLink,
  onCopy,
  onDelete,
}: {
  report: UserReport
  node: AgentNode | undefined
  presets: CommandPreset[]
  now: number
  onOpenLink: (url: string) => void
  onCopy: (report: UserReport) => void
  onDelete: (report: UserReport) => void
}) {
  const [copied, setCopied] = useState(false)
  const blocks = useMemo(() => parseMarkdown(report.body), [report.body])
  const time = useMemo(
    () => formatReportTimestamp(report.created_at, now),
    [report.created_at, now]
  )
  const title = report.title?.trim()
  const emoji = report.emoji?.trim()
  const presetId = report.preset_id ?? node?.preset_id ?? 'custom'
  const senderName = report.node_name.trim() || node?.name || 'Agent'
  const senderRole = resolveReportNodeRole(
    report as UserReport & { node_role?: NodeRole | null },
    node?.role
  )
  const isoTime = Number.isNaN(new Date(report.created_at).getTime())
    ? undefined
    : new Date(report.created_at).toISOString()

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  return (
    <article className="group rounded-[var(--as-radius-md)] border border-line bg-elevated/70 p-3 transition-colors hover:border-line-strong">
      <header className="mb-2 flex items-center gap-2">
        {emoji ? (
          <span
            aria-hidden="true"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] border border-line bg-fill-1 text-[13px]"
          >
            {emoji}
          </span>
        ) : (
          <CliIcon
            presetId={presetId}
            presets={presets}
            startupCommand={node?.startup_command}
            size={22}
          />
        )}
        <span className="min-w-0 truncate text-[13px] font-medium text-ink" title={senderName}>
          {senderName}
        </span>
        {senderRole === 'leader' && <RoleBadge role={senderRole} size={12} />}
        <time
          dateTime={isoTime}
          title={time.absolute}
          className="ml-auto shrink-0 text-[11.5px] text-faint"
        >
          {time.relative}
        </time>
        <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <IconButton
            size="xs"
            tooltip={copied ? '已复制' : '复制 Markdown'}
            onClick={() => {
              onCopy(report)
              setCopied(true)
            }}
          >
            {copied ? <Check className="text-success" /> : <Copy />}
          </IconButton>
          <IconButton
            size="xs"
            tooltip="删除汇报"
            className="hover:text-danger"
            onClick={() => onDelete(report)}
          >
            <Trash2 />
          </IconButton>
        </div>
      </header>
      {title && (
        <h3 className="mb-1.5 text-[13.5px] leading-snug font-semibold break-words text-ink">
          {title}
        </h3>
      )}
      <div className="space-y-2 text-[13px] leading-relaxed text-ink">
        <BlockContent blocks={blocks} onOpenLink={onOpenLink} />
      </div>
    </article>
  )
})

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

export const ReportsPanel = ({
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
}: ReportsPanelProps) => {
  const toast = useToast()
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const prevTaskIdRef = useRef(taskId)
  const prevLastKeyRef = useRef<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [syncedReports, setSyncedReports] = useState(reports)
  const [pendingDelete, setPendingDelete] = useState<UserReport | null>(null)
  const [hasNewBelow, setHasNewBelow] = useState(false)

  if (syncedReports !== reports) {
    setSyncedReports(reports)
    setNow(Date.now())
  }

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])
  const lastReport = reports[reports.length - 1]
  const lastReportKey = lastReport ? `${lastReport.id}:${lastReport.created_at}` : null

  useEffect(() => {
    const syncNow = () => setNow(Date.now())
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') syncNow()
    }
    const timer = window.setInterval(syncNow, 30_000)
    window.addEventListener('focus', syncNow)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', syncNow)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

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
    const reportChanged = prevLastKeyRef.current !== lastReportKey
    prevLastKeyRef.current = lastReportKey
    if (!lastReportKey) return

    if (taskChanged || stickToBottomRef.current) {
      scrollToBottom(taskChanged || isInitialPaint ? 'auto' : 'smooth')
    } else if (reportChanged) {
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

  const handleCopy = useCallback(
    (report: UserReport) => {
      void navigator.clipboard
        .writeText(formatReportMarkdown(report))
        .then(() => toast.success('已复制 Markdown'))
        .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
    },
    [toast]
  )

  const handleCopySnippet = () => {
    void navigator.clipboard
      .writeText(REPORT_USAGE_SNIPPET)
      .then(() => toast.success('已复制命令示例'))
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
  }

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
            <span className="shrink-0 rounded-full bg-fill-2 px-1.5 py-0.5 text-[11px] font-medium text-muted">
              {reports.length}
            </span>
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
          <div className="as-scroll flex h-full flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-[var(--as-radius-md)] border border-line bg-fill-1 text-muted">
              <MessageSquareText size={18} strokeWidth={1.75} />
            </div>
            <h2 className="text-[13.5px] font-semibold text-ink">
              {loading ? '正在加载汇报…' : '暂无关键汇报'}
            </h2>
            <p className="mt-1.5 max-w-[260px] text-[12.5px] leading-relaxed text-muted">
              当任务中的 Agent 得出重要结论、完成里程碑或需要你拍板时，会汇总展示在这里。
            </p>
            <Tooltip content="点击复制命令示例" side="bottom">
              <button
                type="button"
                onClick={handleCopySnippet}
                className="mt-4 flex max-w-full cursor-pointer items-center gap-2 rounded-[var(--as-radius-xs)] border border-line bg-fill-1 px-2.5 py-1.5 text-left font-mono text-[11.5px] text-muted transition-colors outline-none hover:bg-fill-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                <span className="truncate">{REPORT_USAGE_SNIPPET}</span>
                <Copy size={12} strokeWidth={1.75} className="shrink-0" />
              </button>
            </Tooltip>
          </div>
        ) : (
          <>
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              className="as-scroll h-full overflow-y-auto px-3 py-3"
            >
              <div className="space-y-2.5">
                {reports.map((report) => (
                  <ReportCard
                    key={report.id}
                    report={report}
                    node={nodeById.get(report.node_id)}
                    presets={presets}
                    now={now}
                    onOpenLink={onOpenLink}
                    onCopy={handleCopy}
                    onDelete={setPendingDelete}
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

      {/* biome-ignore lint/a11y/useSemanticElements: WAI-ARIA window splitter requires a focusable vertical separator */}
      <div
        role="separator"
        aria-label="调整汇报面板宽度"
        aria-orientation="vertical"
        aria-valuemin={REPORTS_PANEL_MIN_WIDTH}
        aria-valuemax={REPORTS_PANEL_MAX_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={onResizeStart}
        onDoubleClick={onResetWidth}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            onWidthChange(clampReportsPanelWidth(width + 16))
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            onWidthChange(clampReportsPanelWidth(width - 16))
          } else if (event.key === 'Home') {
            event.preventDefault()
            onWidthChange(REPORTS_PANEL_MIN_WIDTH)
          } else if (event.key === 'End') {
            event.preventDefault()
            onWidthChange(REPORTS_PANEL_MAX_WIDTH)
          }
        }}
        className={cn(
          'absolute top-0 -left-0.5 z-30 h-full w-1 cursor-col-resize touch-none outline-none',
          'after:absolute after:inset-y-0 after:left-0.5 after:w-0.5 after:bg-transparent after:transition-colors',
          'hover:after:bg-accent/60 focus-visible:after:bg-accent',
          resizing && 'after:bg-accent'
        )}
      />

      {pendingDelete && (
        <ConfirmDialog
          title="删除汇报"
          description={`确定删除来自 ${pendingDelete.node_name || 'Agent'} 的这条汇报吗？删除后不可恢复。`}
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setPendingDelete(null)}
          onConfirm={() => onDeleteReport(pendingDelete.id)}
        />
      )}
    </aside>
  )
}
