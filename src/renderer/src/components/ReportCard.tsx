import { Check, Copy, Layers, MessageSquareText, Trash2 } from 'lucide-react'
import { memo, useMemo } from 'react'
import { Badge, Button, IconButton, Tooltip, useCopy } from '@/ui'
import type { CommandPreset, NodeRole } from '../../../shared/types.ts'
import { parseMarkdown } from '../report-markdown.ts'
import {
  formatReportMarkdown,
  formatReportTimestamp,
  type ReportsScope,
  resolveReportNodeName,
  resolveReportNodeRole,
  type UserReport,
} from '../reports-types.ts'
import { CliIcon, RoleBadge } from './icons.tsx'
import { BlockContent } from './ReportMarkdown.tsx'

const REPORT_USAGE_SNIPPET = 'studio report --user --title "结论标题" "关键结果..."'

export interface ReportSender {
  name: string
  role: NodeRole
  presetId: string | null
  startupCommand: string | null
}

export const ReportCard = memo(function ReportCard({
  userReport,
  sender,
  presets,
  now,
  taskName,
  onSelectTask,
  onOpenLink,
  onDelete,
}: {
  userReport: UserReport
  sender: ReportSender | undefined
  presets: CommandPreset[]
  now: number
  taskName?: string
  onSelectTask?: (taskId: string, nodeId: string) => void
  onOpenLink: (url: string) => void
  onDelete: (userReport: UserReport) => void
}) {
  const { copied, copy } = useCopy()
  const blocks = useMemo(() => parseMarkdown(userReport.body), [userReport.body])
  const time = useMemo(
    () => formatReportTimestamp(userReport.created_at, now),
    [userReport.created_at, now]
  )
  const title = userReport.title?.trim()
  const emoji = userReport.emoji?.trim()
  const presetId = userReport.preset_id ?? sender?.presetId ?? 'custom'
  const senderName = resolveReportNodeName(userReport, sender?.name)
  const senderRole = resolveReportNodeRole(userReport, sender?.role)
  const createdAt = new Date(userReport.created_at)
  const isoTime = Number.isNaN(createdAt.getTime()) ? undefined : createdAt.toISOString()

  return (
    <article className="group rounded-[var(--as-radius-md)] border border-line bg-paper p-3.5 shadow-card transition-colors hover:border-line-strong">
      <header className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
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
            startupCommand={sender?.presetId === presetId ? sender.startupCommand : null}
            size={22}
          />
        )}
        <span className="flex min-w-0 flex-1 items-center gap-1">
          <span
            className="truncate text-[13px] font-medium text-ink select-text"
            title={senderName}
          >
            {senderName}
          </span>
          {senderRole === 'leader' && <RoleBadge role={senderRole} size={12} />}
        </span>
        {taskName && (
          <div className="min-w-0 max-w-[132px] @max-[392px]/reports:order-last @max-[392px]/reports:max-w-full @max-[392px]/reports:basis-full">
            {onSelectTask ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onSelectTask(userReport.task_id, userReport.node_id)}
                title={`跳转到任务：${taskName}`}
                className="h-5 max-w-full cursor-pointer gap-1 rounded-full bg-fill-2 px-2 text-[11px] font-medium text-muted hover:bg-fill-3 hover:text-ink"
              >
                <Layers size={11} strokeWidth={1.75} className="shrink-0" />
                <span className="truncate">{taskName}</span>
              </Button>
            ) : (
              <Badge size="xs" title={taskName} className="max-w-full truncate">
                {taskName}
              </Badge>
            )}
          </div>
        )}
        <time
          dateTime={isoTime}
          title={time.absolute}
          className="ml-auto shrink-0 text-[11.5px] text-muted select-text"
        >
          {time.relative}
        </time>
        <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <IconButton
            size="xs"
            tooltip={copied ? '已复制' : '复制 Markdown'}
            onClick={() => void copy(formatReportMarkdown(userReport), '已复制 Markdown')}
          >
            {copied ? <Check className="text-success" /> : <Copy />}
          </IconButton>
          <IconButton
            size="xs"
            tooltip="删除汇报"
            className="hover:text-danger"
            onClick={() => onDelete(userReport)}
          >
            <Trash2 />
          </IconButton>
        </div>
      </header>
      {title && (
        <h3 className="mb-1.5 cursor-text text-[14px] leading-snug font-semibold break-words text-ink select-text">
          {title}
        </h3>
      )}
      <div className="cursor-text space-y-2 text-[13px] leading-relaxed text-ink select-text">
        <BlockContent blocks={blocks} onOpenLink={onOpenLink} showCodeCopy />
      </div>
    </article>
  )
})

const EMPTY_REPORTS_TITLE: Record<ReportsScope, string> = {
  task: '当前任务暂无关键汇报',
  project: '整个项目暂无关键汇报',
}

const EMPTY_REPORTS_HINT: Record<ReportsScope, string> = {
  task: '当任务中的 Agent 得出重要结论、完成里程碑或需要你拍板时，会汇总展示在这里。',
  project: '项目内各任务的 Agent 得出重要结论、完成里程碑或需要你拍板时，会按时间汇总在这里。',
}

export const ReportsEmptyState = ({
  loading,
  scope = 'task',
  independent = false,
}: {
  loading: boolean
  scope?: ReportsScope
  independent?: boolean
}) => {
  const { copy } = useCopy()
  const title =
    independent && scope === 'project' ? '独立任务暂无关键汇报' : EMPTY_REPORTS_TITLE[scope]
  return (
    <div className="as-scroll flex h-full flex-col items-center justify-center overflow-y-auto px-6 py-8 text-center select-text">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-[var(--as-radius-md)] border border-line bg-fill-1 text-muted">
        <MessageSquareText size={18} strokeWidth={1.75} />
      </div>
      <h2 className="text-[13.5px] font-semibold text-ink">{loading ? '正在加载汇报…' : title}</h2>
      <p className="mt-1.5 max-w-[260px] text-[12.5px] leading-relaxed text-muted">
        {independent && scope === 'project'
          ? '所有独立任务的关键汇报会按时间汇总在这里。'
          : EMPTY_REPORTS_HINT[scope]}
      </p>
      <Tooltip content="点击复制命令示例" side="bottom">
        <button
          type="button"
          onClick={() => void copy(REPORT_USAGE_SNIPPET, '已复制命令示例')}
          className="mt-4 flex max-w-full cursor-pointer items-center gap-2 rounded-[var(--as-radius-xs)] border border-line bg-fill-1 px-2.5 py-1.5 text-left font-mono text-[11.5px] text-muted transition-colors outline-none hover:bg-fill-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          <span className="truncate">{REPORT_USAGE_SNIPPET}</span>
          <Copy size={12} strokeWidth={1.75} className="shrink-0" />
        </button>
      </Tooltip>
    </div>
  )
}
