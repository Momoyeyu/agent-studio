import {
  Check,
  ChevronsUpDown,
  Ellipsis,
  FolderInput,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react'
import { memo } from 'react'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  StatusDot,
} from '@/ui'
import type { Project, Task } from '../../../shared/types.ts'
import {
  type AggregateDotStatus,
  formatBadgeCount,
  resolveAggregateStatus,
  type TaskAttentionSummary,
} from '../workspace-badges.ts'

const AGGREGATE_STATUS_LABELS: Record<AggregateDotStatus, string> = {
  escalated: '有 Agent 需要决策',
  exited: '有 Agent 出错退出',
  running: '有 Agent 工作中',
  starting: '有 Agent 正在启动',
  idle: '全部空闲',
  stopped: '全部离线',
}

interface TaskSwitcherProps {
  project: Project | null
  tasks: Task[]
  task: Task | null
  attentionByTask?: ReadonlyMap<string, TaskAttentionSummary>
  onSelectTask: (taskId: string) => void
  onNewTask: () => void
  onRenameTask: (taskId: string) => void
  onMoveTask: (taskId: string) => void
  onDeleteTask: (taskId: string) => void
}

export const TaskStatusIndicator = ({ summary }: { summary: TaskAttentionSummary | undefined }) => {
  if (!summary) return null
  const status = resolveAggregateStatus(summary)
  if (!status) return null
  const label =
    status === 'escalated'
      ? `${summary.escalated} 个 Agent 需要你决策`
      : AGGREGATE_STATUS_LABELS[status]
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5" title={label}>
      {summary.interaction > 0 && status !== 'escalated' && (
        <MessageCircleQuestion
          size={13}
          strokeWidth={1.75}
          aria-hidden="true"
          className="text-muted"
        />
      )}
      {status === 'escalated' ? (
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-warning" />
      ) : (
        <StatusDot status={status} size="sm" title={label} />
      )}
      <span className="sr-only">{label}</span>
    </span>
  )
}

export const TaskSwitcher = memo(function TaskSwitcher({
  project,
  tasks,
  task,
  attentionByTask,
  onSelectTask,
  onNewTask,
  onRenameTask,
  onMoveTask,
  onDeleteTask,
}: TaskSwitcherProps) {
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            aria-label="切换任务"
            title={`${project?.name ?? '独立任务'} / ${task?.name ?? '选择任务'}`}
            data-tauri-drag-region="false"
            className="h-8 min-w-0 flex-1 justify-between gap-2 px-2.5 text-[13.5px] font-medium text-ink hover:bg-fill-2"
          >
            <span className="truncate">{task?.name ?? project?.name ?? '独立任务'}</span>
            <ChevronsUpDown className="text-faint" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[248px]">
          <DropdownMenuLabel className="truncate">{project?.name ?? '独立任务'}</DropdownMenuLabel>
          {tasks.length === 0 && <DropdownMenuItem disabled>无任务</DropdownMenuItem>}
          {tasks.map((t) => {
            const summary = attentionByTask?.get(t.id)
            return (
              <DropdownMenuItem
                key={t.id}
                title={t.name}
                aria-current={t.id === task?.id || undefined}
                onSelect={() => onSelectTask(t.id)}
              >
                <span className="flex w-full min-w-0 items-center justify-between gap-2">
                  <span className="line-clamp-2 min-w-0 whitespace-normal [overflow-wrap:anywhere]">
                    {t.name}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <TaskStatusIndicator summary={summary} />
                    {summary && summary.unread > 0 && (
                      <Badge size="xs" tone="accent" title={`${summary.unread} 条未读汇报`}>
                        {formatBadgeCount(summary.unread)}
                      </Badge>
                    )}
                    {t.id === task?.id && <Check className="h-4 w-4 shrink-0 text-accent" />}
                  </span>
                </span>
              </DropdownMenuItem>
            )
          })}
          <DropdownMenuSeparator />
          <DropdownMenuItem icon={<Plus />} onSelect={onNewTask}>
            新建任务
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <IconButton
        size="sm"
        tooltip="新建任务"
        tooltipSide="bottom"
        onClick={onNewTask}
        data-tauri-drag-region="false"
        className="shrink-0"
      >
        <Plus />
      </IconButton>
      {task && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton
              aria-label="任务操作"
              size="sm"
              tooltip="任务操作"
              tooltipSide="bottom"
              data-tauri-drag-region="false"
              className="shrink-0"
            >
              <Ellipsis />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem icon={<FolderInput />} onSelect={() => onMoveTask(task.id)}>
              移动到项目…
            </DropdownMenuItem>
            <DropdownMenuItem icon={<Pencil />} onSelect={() => onRenameTask(task.id)}>
              重命名任务
            </DropdownMenuItem>
            <DropdownMenuItem icon={<Trash2 />} danger onSelect={() => onDeleteTask(task.id)}>
              删除任务
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  )
})
