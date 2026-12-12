import { Check, ChevronsUpDown, Ellipsis, Pencil, Plus, Trash2 } from 'lucide-react'
import { memo } from 'react'
import {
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

interface TaskSwitcherProps {
  project: Project
  tasks: Task[]
  task: Task | null
  onSelectTask: (taskId: string) => void
  onNewTask: () => void
  onRenameTask: (taskId: string) => void
  onDeleteTask: (taskId: string) => void
}

export const TaskSwitcher = memo(function TaskSwitcher({
  project,
  tasks,
  task,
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
        <DropdownMenuContent align="start" className="w-[228px]">
          <DropdownMenuLabel className="truncate">{project.name}</DropdownMenuLabel>
          {tasks.length === 0 && <DropdownMenuItem disabled>无任务</DropdownMenuItem>}
          {tasks.map((t) => (
            <DropdownMenuItem key={t.id} onSelect={() => onSelectTask(t.id)}>
              <span className="flex w-full items-center justify-between gap-2">
                <span className="truncate">{t.name}</span>
                {t.id === task?.id && <Check className="h-4 w-4 shrink-0 text-accent" />}
              </span>
            </DropdownMenuItem>
          ))}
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
