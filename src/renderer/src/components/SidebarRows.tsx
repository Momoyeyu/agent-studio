import {
  Archive,
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  MessageCircle,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings2,
  Trash2,
  UserPlus,
  UsersRound,
} from 'lucide-react'
import type { KeyboardEvent } from 'react'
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
          label: '新建任务',
          icon: <Plus />,
          onSelect: () => dialogs.openTaskInProject(project.id),
        },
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
    : [
        {
          label: '新建任务',
          icon: <Plus />,
          onSelect: () => dialogs.openTaskInProject(null),
        },
      ]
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
          aria-expanded={expanded}
          aria-current={active ? 'true' : undefined}
          title={tooltip}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') onOpenChange(true)
            if (event.key === 'ArrowLeft') onOpenChange(false)
          }}
          onClick={() => {
            onOpenChange(!expanded)
            onSelect()
          }}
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

const handleTaskMenuKey = (event: KeyboardEvent<HTMLButtonElement>) => {
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
  event.preventDefault()
  const bounds = event.currentTarget.getBoundingClientRect()
  event.currentTarget.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: bounds.left,
      clientY: bounds.bottom,
    })
  )
}

export const TaskRow = ({
  item: { task, nodes },
  attention,
  active,
  origin,
  nested,
  onSelect,
  onSetPinned,
  onArchive,
  dialogs,
  drag,
}: Pick<RowProps, 'active' | 'onSelect' | 'dialogs'> & {
  item: SidebarTask
  attention?: TaskAttentionSummary
  origin?: string
  nested?: boolean
  onSetPinned: (pinned: boolean) => void
  onArchive: () => void
  drag: ReturnType<typeof useTaskDrag>
}) => {
  const pinned = task.pinned_at != null
  const PinIcon = pinned ? PinOff : Pin
  const pinLabel = pinned ? '取消置顶' : '置顶任务'
  const togglePinned = () => onSetPinned(!pinned)
  const actions = [
    { label: pinLabel, icon: <PinIcon />, onSelect: togglePinned },
    {
      label: '新建顶层 Agent',
      icon: <UserPlus />,
      onSelect: () => dialogs.setRecruitRootTask(task),
    },
    { label: '移动到项目…', icon: <FolderInput />, onSelect: () => dialogs.setMoveTaskId(task.id) },
    { label: '重命名任务', icon: <Pencil />, onSelect: () => dialogs.setRenameTaskId(task.id) },
    { label: '归档任务', icon: <Archive />, onSelect: onArchive },
    {
      label: '删除任务',
      icon: <Trash2 />,
      danger: true,
      onSelect: () => dialogs.setDeleteTaskId(task.id),
    },
  ]
  const isMoving = drag.movingId === task.id

  return (
    <div
      className={cn(
        'group/row relative flex items-center gap-0.5 rounded-as-sm px-1',
        origin ? 'h-12' : 'h-9',
        nested && 'ml-4',
        active
          ? 'bg-selected text-ink shadow-[inset_0_0_0_1px_var(--as-accent-soft)]'
          : 'text-ink/90 hover:bg-fill-1',
        (isMoving || drag.draggingId === task.id) && 'opacity-50'
      )}
    >
      <SidebarRowMenu
        label={`${task.name}的任务操作`}
        actions={actions}
        quickAction={
          <IconButton
            size="xs"
            className="[@media(hover:hover)]:not-group-hover/row:not-group-focus-within/row:hidden"
            tooltip="归档任务"
            tooltipSide="right"
            aria-label={`归档「${task.name}」`}
            disabled={isMoving}
            onClick={onArchive}
          >
            <Archive className="size-[13px]!" />
          </IconButton>
        }
      >
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            'min-w-0 flex-1 cursor-grab justify-start gap-1.5 px-1 text-[13.5px] font-normal text-inherit hover:bg-transparent active:cursor-grabbing',
            origin && 'h-11'
          )}
          data-sidebar-row="task"
          aria-keyshortcuts="Shift+F10"
          onKeyDown={handleTaskMenuKey}
          data-task-id={task.id}
          data-pinned-copy={origin ? 'true' : undefined}
          title={`${origin ? `${origin} / ` : ''}${task.name} · 拖到项目或独立任务分组即可移动`}
          aria-current={active ? 'page' : undefined}
          disabled={isMoving}
          draggable={!drag.movingId}
          onDragStart={(event) => drag.startDrag(task, event)}
          onDragEnd={drag.endDrag}
          onClick={onSelect}
        >
          <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center">
            <MessageCircle className="size-[13px]! text-muted" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col text-left leading-tight">
            <span className={cn('truncate', active && 'font-medium')}>{task.name}</span>
            {origin && (
              <span className="truncate text-[11px] text-muted" title={origin}>
                {origin}
              </span>
            )}
          </span>
          {nodes.length > 1 && (
            <span
              className="flex items-center gap-1 text-[11px] text-muted tabular-nums @max-[250px]/sidebar:hidden group-hover/row:hidden group-focus-within/row:hidden"
              title={`${nodes.length} 个 Agent`}
            >
              <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center">
                <UsersRound className="size-3!" />
              </span>
              {nodes.length}
            </span>
          )}
          <UnreadBadge count={attention?.unread ?? 0} />
          <TaskStatusIndicator summary={attention} />
        </Button>
      </SidebarRowMenu>
      <IconButton
        size="xs"
        tooltip={pinLabel}
        aria-label={`${pinLabel}「${task.name}」`}
        aria-pressed={pinned}
        onClick={togglePinned}
        className={
          pinned
            ? 'text-accent'
            : '[@media(hover:hover)]:not-group-hover/row:not-group-focus-within/row:hidden'
        }
      >
        <PinIcon className="size-3!" />
      </IconButton>
    </div>
  )
}
