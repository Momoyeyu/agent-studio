import {
  Check,
  ChevronsUpDown,
  Ellipsis,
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
} from '@/ui'
import type { Project, Task } from '../../../shared/types.ts'
import {
  formatBadgeCount,
  getTaskStatusSlot,
  type TaskAttentionSummary,
} from '../workspace-badges.ts'

interface TaskSwitcherProps {
  project: Project
  tasks: Task[]
  task: Task | null
  attentionByTask?: ReadonlyMap<string, TaskAttentionSummary>
  onSelectTask: (taskId: string) => void
  onNewTask: () => void
  onRenameTask: (taskId: string) => void
  onDeleteTask: (taskId: string) => void
}

const TaskStatusIndicator = ({ summary }: { summary: TaskAttentionSummary | undefined }) => {
  if (!summary) return null
  const slot = getTaskStatusSlot(summary)
  if (!slot) return null
  if (slot === 'escalated') {
    return (
      <span title={`${summary.escalated} 个 Agent 需要你决策`} className="inline-flex shrink-0">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-warning" />
        <span className="sr-only">有 Agent 需要决策</span>
      </span>
    )
  }
  if (slot === 'interaction') {
    return (
      <span title={`${summary.interaction} 个 Agent 等待交互`} className="inline-flex shrink-0">
        <MessageCircleQuestion
          size={13}
          strokeWidth={1.75}
          aria-hidden="true"
          className="text-muted"
        />
        <span className="sr-only">有 Agent 等待交互</span>
      </span>
    )
  }
  if (slot === 'exited') {
    return (
      <span title={`${summary.exited} 个 Agent 异常退出`} className="inline-flex shrink-0">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-exited" />
        <span className="sr-only">有 Agent 异常退出</span>
      </span>
    )
  }
  return (
    <span
      title="运行中"
      aria-hidden="true"
      className="h-1.5 w-1.5 shrink-0 rounded-full bg-running"
    />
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
            title={`${project.name} / ${task?.name ?? '选择任务'}`}
            className="titlebar-no-drag h-8 min-w-0 flex-1 justify-between gap-2 px-2.5 text-[13.5px] font-medium text-ink hover:bg-fill-2"
          >
            <span className="truncate">{task?.name ?? '选择任务'}</span>
            <ChevronsUpDown className="text-faint" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-[248px]">
          <DropdownMenuLabel className="truncate">{project.name}</DropdownMenuLabel>
          {tasks.length === 0 && <DropdownMenuItem disabled>无任务</DropdownMenuItem>}
          {tasks.map((t) => {
            const summary = attentionByTask?.get(t.id)
            return (
              <DropdownMenuItem key={t.id} onSelect={() => onSelectTask(t.id)}>
                <span className="flex w-full min-w-0 items-center justify-between gap-2">
                  <span className="truncate">{t.name}</span>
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
        className="titlebar-no-drag shrink-0"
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
              className="titlebar-no-drag shrink-0"
            >
              <Ellipsis />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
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
