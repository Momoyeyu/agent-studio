import {
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  GripVertical,
  MessageCircle,
  MessagesSquare,
  Pencil,
  Plus,
  Settings2,
  Trash2,
  UserPlus,
  UsersRound,
} from 'lucide-react'
import { Badge, Button, cn, IconButton, StatusDot } from '@/ui'
import type { Project } from '../../../shared/types.ts'
import type { useTaskDrag } from '../hooks/useTaskDrag.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import {
  formatBadgeCount,
  formatProjectAttentionTooltip,
  type ProjectAttentionSummary,
  type TaskAttentionSummary,
} from '../workspace-badges.ts'
import { SidebarRowMenu } from './SidebarRowMenu.tsx'
import { TaskStatusIndicator } from './TaskSwitcher.tsx'
import { groupName, type SidebarTask } from './workspace-tree.ts'

interface RowProps {
  active: boolean
  expanded: boolean
  onOpenChange: (open: boolean) => void
  onSelect: () => void
  dialogs: WorkspaceDialogsState
}

const UnreadBadge = ({ count }: { count: number }) =>
  count > 0 ? (
    <Badge size="xs" tone="accent" title={`${count} 条未读汇报`}>
      {formatBadgeCount(count)}
    </Badge>
  ) : null

export const ProjectRow = ({
  project,
  attention,
  active,
  expanded,
  onOpenChange,
  onSelect,
  dialogs,
  dropTarget,
}: RowProps & {
  project: Project | null
  attention?: ProjectAttentionSummary
  dropTarget: boolean
}) => {
  const name = groupName(project)
  const tooltip = formatProjectAttentionTooltip(name, attention)
  const FolderIcon = expanded ? FolderOpen : Folder
  const actions = project
    ? [
        {
          label: '项目设置（名称与目录）',
          icon: <Settings2 />,
          onSelect: () => dialogs.setEditProject(project),
        },
        {
          label: '重命名项目',
          icon: <Pencil />,
          onSelect: () => dialogs.setRenameProject(project),
        },
        {
          label: '删除项目',
          icon: <Trash2 />,
          danger: true,
          onSelect: () => dialogs.setDeleteProject(project),
        },
      ]
    : []
  return (
    <div
      className={cn(
        'group/row flex h-9 items-center rounded-as-sm pr-1 pl-0.5 text-muted hover:bg-fill-1',
        active && 'text-ink',
        dropTarget &&
          'bg-accent-soft text-accent ring-1 ring-inset ring-accent hover:bg-accent-soft'
      )}
    >
      <IconButton
        size="xs"
        className="h-6 w-6"
        aria-expanded={expanded}
        aria-label={`${expanded ? '折叠' : '展开'}${name}`}
        onClick={() => onOpenChange(!expanded)}
      >
        <ChevronRight className={cn('motion-safe:transition-transform', expanded && 'rotate-90')} />
      </IconButton>
      <SidebarRowMenu label={`${name}的项目操作`} actions={actions}>
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 flex-1 justify-start gap-2 px-0.5 font-semibold text-inherit hover:bg-transparent"
          data-sidebar-row="project"
          aria-current={active ? 'true' : undefined}
          title={tooltip}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') onOpenChange(true)
            if (event.key === 'ArrowLeft') onOpenChange(false)
          }}
          onClick={onSelect}
        >
          {project ? (project.emoji ?? <FolderIcon />) : <MessagesSquare />}
          <span className="min-w-0 truncate">{name}</span>
          {!expanded && attention && (
            <>
              <UnreadBadge count={attention.unreadCount} />
              {attention.status === 'escalated' ? (
                <span className="h-2 w-2 shrink-0 rounded-full bg-warning" />
              ) : (
                attention.status && (
                  <StatusDot status={attention.status} size="sm" title={tooltip} />
                )
              )}
            </>
          )}
        </Button>
      </SidebarRowMenu>
      <IconButton
        size="xs"
        tooltip={`在「${name}」中新建任务`}
        tooltipSide="right"
        onClick={() => dialogs.openTaskInProject(project?.id ?? null)}
      >
        <Plus />
      </IconButton>
    </div>
  )
}

export const TaskRow = ({
  item: { task, nodes },
  attention,
  active,
  expanded,
  onOpenChange,
  onSelect,
  dialogs,
  drag,
}: RowProps & {
  item: SidebarTask
  attention?: TaskAttentionSummary
  drag: ReturnType<typeof useTaskDrag>
}) => {
  const actions = [
    {
      label: '新建顶层 Agent',
      icon: <UserPlus />,
      onSelect: () => dialogs.setRecruitRootTask(task),
    },
    { label: '移动到项目…', icon: <FolderInput />, onSelect: () => dialogs.setMoveTaskId(task.id) },
    { label: '重命名任务', icon: <Pencil />, onSelect: () => dialogs.setRenameTaskId(task.id) },
    {
      label: '删除任务',
      icon: <Trash2 />,
      danger: true,
      onSelect: () => dialogs.setDeleteTaskId(task.id),
    },
  ]
  const isMoving = drag.movingId === task.id
  const dragProps = {
    draggable: !drag.movingId,
    onDragStart: (event: React.DragEvent) => drag.startDrag(task, event),
    onDragEnd: drag.endDrag,
  }
  return (
    <div
      className={cn(
        'group/row relative ml-8 flex h-9 items-center gap-0.5 rounded-as-sm pr-1 pl-1 @max-[250px]/sidebar:ml-6',
        active && !expanded ? 'bg-selected text-ink' : 'text-ink/90 hover:bg-fill-1',
        (isMoving || drag.draggingId === task.id) && 'opacity-50'
      )}
    >
      <IconButton
        size="xs"
        {...dragProps}
        className="h-6 w-6 text-faint"
        disabled={!nodes.length || isMoving}
        aria-label={`${expanded ? '折叠' : '展开'}「${task.name}」的 Agent`}
        aria-expanded={expanded}
        onClick={() => onOpenChange(!expanded)}
      >
        {nodes.length < 2 && !expanded ? (
          <MessageCircle />
        ) : (
          <ChevronRight
            className={cn('motion-safe:transition-transform', expanded && 'rotate-90')}
          />
        )}
      </IconButton>
      <SidebarRowMenu label={`${task.name}的任务操作`} actions={actions}>
        <Button
          variant="ghost"
          size="sm"
          className="min-w-0 flex-1 cursor-grab justify-start gap-1.5 px-1 text-[13.5px] font-normal text-inherit hover:bg-transparent active:cursor-grabbing"
          data-sidebar-row="task"
          data-task-id={task.id}
          title={`${task.name} · 拖到项目或独立任务分组即可移动`}
          aria-current={active ? 'page' : undefined}
          disabled={isMoving}
          {...dragProps}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight' && nodes.length) onOpenChange(true)
            if (event.key === 'ArrowLeft') onOpenChange(false)
          }}
          onClick={onSelect}
        >
          <GripVertical
            aria-hidden="true"
            className="absolute -left-4 text-faint opacity-0 group-hover/row:opacity-100"
          />
          <span className={cn('min-w-0 flex-1 truncate text-left', active && 'font-medium')}>
            {task.name}
          </span>
          {nodes.length > 1 && !expanded && (
            <span
              className="flex items-center gap-1 text-[11px] text-muted tabular-nums @max-[250px]/sidebar:hidden"
              title={`${nodes.length} 个 Agent`}
            >
              <UsersRound aria-hidden="true" className="size-3" /> {nodes.length}
            </span>
          )}
          <UnreadBadge count={attention?.unread ?? 0} />
          <TaskStatusIndicator summary={attention} />
        </Button>
      </SidebarRowMenu>
    </div>
  )
}
