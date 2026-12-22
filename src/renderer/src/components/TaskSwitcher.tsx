import {
  Archive,
  Check,
  ChevronsUpDown,
  Ellipsis,
  FolderInput,
  MessageCircleQuestion,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { Fragment, memo } from 'react'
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

export interface TaskSwitcherProps {
  project: Project | null
  projects: Project[]
  tasks: Task[]
  task: Task | null
  attentionByTask?: ReadonlyMap<string, TaskAttentionSummary>
  onSelectTask: (taskId: string) => void
  onNewTask: () => void
  onRecruitRoot: (task: Task) => void
  onSetTaskPinned: (taskId: string, pinned: boolean) => void
  onRenameTask: (taskId: string) => void
  onMoveTask: (taskId: string) => void
  onArchiveTask: (taskId: string) => void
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

const TaskChoice = ({
  task,
  selected,
  summary,
  onSelect,
}: {
  task: Task
  selected: boolean
  summary?: TaskAttentionSummary
  onSelect: () => void
}) => (
  <DropdownMenuItem title={task.name} aria-current={selected || undefined} onSelect={onSelect}>
    <span className="flex w-full min-w-0 items-center justify-between gap-2">
      <span className="line-clamp-2 min-w-0 whitespace-normal [overflow-wrap:anywhere]">
        {task.name}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        {task.pinned_at != null && <Pin size={12} className="text-accent" />}
        <TaskStatusIndicator summary={summary} />
        {summary && summary.unread > 0 && (
          <Badge size="xs" tone="accent" title={`${summary.unread} 条未读汇报`}>
            {formatBadgeCount(summary.unread)}
          </Badge>
        )}
        {selected && <Check className="h-4 w-4 shrink-0 text-accent" />}
      </span>
    </span>
  </DropdownMenuItem>
)

export const TaskSwitcher = memo(function TaskSwitcher({
  project,
  projects,
  tasks,
  task,
  attentionByTask,
  onSelectTask,
  onNewTask,
  onRecruitRoot,
  onSetTaskPinned,
  onRenameTask,
  onMoveTask,
  onArchiveTask,
  onDeleteTask,
}: TaskSwitcherProps) {
  const grouped = [null, ...projects].map((owner) => ({
    owner,
    tasks: tasks.filter((candidate) => candidate.project_id === (owner?.id ?? null)),
  }))
  const pinned = task?.pinned_at != null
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
            className="h-8 min-w-0 flex-1 justify-between gap-1 px-1.5 text-[13.5px] font-medium text-ink hover:bg-fill-2"
          >
            <span className="truncate">{task?.name ?? project?.name ?? '独立任务'}</span>
            <ChevronsUpDown className="text-faint" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="as-scroll w-[248px] max-h-[min(65vh,440px)] overflow-y-auto"
        >
          {tasks.length === 0 && <DropdownMenuItem disabled>无任务</DropdownMenuItem>}
          {grouped.map(
            ({ owner, tasks: groupTasks }) =>
              groupTasks.length > 0 && (
                <Fragment key={owner?.id ?? ''}>
                  <DropdownMenuLabel className="truncate">
                    {owner?.name ?? '独立任务'}
                  </DropdownMenuLabel>
                  {groupTasks.map((candidate) => (
                    <TaskChoice
                      key={candidate.id}
                      task={candidate}
                      selected={candidate.id === task?.id}
                      summary={attentionByTask?.get(candidate.id)}
                      onSelect={() => onSelectTask(candidate.id)}
                    />
                  ))}
                </Fragment>
              )
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem icon={<Plus />} onSelect={onNewTask}>
            新建任务
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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
            <DropdownMenuItem
              icon={pinned ? <PinOff /> : <Pin />}
              onSelect={() => onSetTaskPinned(task.id, !pinned)}
            >
              {pinned ? '取消置顶' : '置顶任务'}
            </DropdownMenuItem>
            <DropdownMenuItem icon={<UserPlus />} onSelect={() => onRecruitRoot(task)}>
              新建顶层 Agent
            </DropdownMenuItem>
            <DropdownMenuItem icon={<FolderInput />} onSelect={() => onMoveTask(task.id)}>
              移动到项目…
            </DropdownMenuItem>
            <DropdownMenuItem icon={<Pencil />} onSelect={() => onRenameTask(task.id)}>
              重命名任务
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem icon={<Archive />} onSelect={() => onArchiveTask(task.id)}>
              归档任务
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
