import {
  ArrowLeftRight,
  AtSign,
  Copy,
  MessageCircleQuestion,
  MessageSquareWarning,
  Pencil,
  Play,
  RotateCw,
  Settings2,
  Square,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { memo } from 'react'
import {
  Badge,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  cn,
  IconButton,
  StatusDot,
  TreeItem,
} from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeInteractionState,
  NodeMovePosition,
} from '../../../shared/types.ts'
import { resolveTopologyRole } from '../node-settings-form.ts'
import {
  formatBadgeCount,
  formatNodeStatusLabel,
  resolveNodeDotStatus,
} from '../workspace-badges.ts'
import { CliIcon, RoleBadge } from './icons.tsx'

export interface OrgTreeParentHandlers {
  onSelect: (id: string) => void
  onRecruit: (node: AgentNode) => void
  onOpenSettings: (node: AgentNode) => void
  onHandoffNode: (node: AgentNode) => void
  onRename: (node: AgentNode, name: string) => Promise<void>
  onMove: (node: AgentNode, target: AgentNode | null, position: NodeMovePosition) => Promise<void>
  onStart: (node: AgentNode) => void
  onRestart: (node: AgentNode) => void
  onStop: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}

export interface OrgTreeRowController {
  presets: CommandPreset[]
  beginDrag: (node: AgentNode, event: React.DragEvent) => void
  hoverDrag: (
    target: AgentNode,
    hasChildren: boolean,
    expanded: boolean,
    event: React.DragEvent
  ) => void
  leaveDrag: (nodeId: string | null, event: React.DragEvent) => void
  dropDrag: (target: AgentNode, event: React.DragEvent) => void
  endDrag: () => void
  trackPress: (nodeId: string, event: React.PointerEvent) => void
  maybeRename: (node: AgentNode, isEditing: boolean, event: React.MouseEvent) => void
  toggleCollapse: (id: string) => void
  startRename: (node: AgentNode) => void
  renameFromMenu: (node: AgentNode) => void
  closeMenu: (event: Event) => void
  updateDraftName: (value: string) => void
  commitRename: (node: AgentNode) => void
  cancelRename: (nodeId: string) => void
  select: (id: string) => void
  recruit: (node: AgentNode) => void
  openSettings: (node: AgentNode) => void
  handoff: (node: AgentNode) => void
  restart: (node: AgentNode) => void
  stop: (node: AgentNode) => void
  start: (node: AgentNode) => void
  remove: (node: AgentNode) => void
  copy: (text: string, message?: string) => Promise<boolean>
}

interface OrgTreeNodeProps {
  node: AgentNode
  interaction: NodeInteractionState | undefined
  controller: OrgTreeRowController
  depth: number
  hasChildren: boolean
  expanded: boolean
  isSelected: boolean
  isEditing: boolean
  editValue: string
  dragEnabled: boolean
  isDragging: boolean
  activeDrop: NodeMovePosition | null
  children?: React.ReactNode
}

const InteractionBadge = ({ interaction }: { interaction: NodeInteractionState | undefined }) => {
  if (!interaction) return null
  const title = interaction.escalated_to_user
    ? `需要你决策：${interaction.escalation_note?.trim() || interaction.label}`
    : `等待交互：${interaction.label}`
  if (!interaction.escalated_to_user) {
    return (
      <span
        data-node-interaction={interaction.kind}
        data-interaction-escalated="false"
        title={title}
        className="inline-flex shrink-0 items-center text-muted"
      >
        <MessageCircleQuestion
          size={13}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        <span className="sr-only">{title}</span>
      </span>
    )
  }
  return (
    <span
      data-node-interaction={interaction.kind}
      data-interaction-escalated="true"
      title={title}
      className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-warning/15 px-1.5 text-[10.5px] leading-none font-medium text-ink ring-1 ring-inset ring-warning/30"
    >
      <MessageSquareWarning
        size={11}
        strokeWidth={2}
        aria-hidden="true"
        className="shrink-0 text-warning"
      />
      <span aria-hidden="true">需决策</span>
      <span className="sr-only">{title}</span>
    </span>
  )
}

const NodeMenuItems = ({
  node,
  isRunning,
  controller,
}: {
  node: AgentNode
  isRunning: boolean
  controller: OrgTreeRowController
}) => (
  <>
    <ContextMenuItem icon={<UserPlus />} onSelect={() => controller.recruit(node)}>
      招聘子 Agent
    </ContextMenuItem>
    <ContextMenuItem icon={<Pencil />} onSelect={() => controller.renameFromMenu(node)}>
      重命名
    </ContextMenuItem>
    <ContextMenuItem icon={<Settings2 />} onSelect={() => controller.openSettings(node)}>
      节点设置…
    </ContextMenuItem>
    <ContextMenuSeparator />
    <ContextMenuItem icon={<ArrowLeftRight />} onSelect={() => controller.handoff(node)}>
      接力
    </ContextMenuItem>
    <ContextMenuSeparator />
    <ContextMenuItem
      icon={<AtSign />}
      onSelect={() => void controller.copy(`@${node.name}`, `已复制 @${node.name}`)}
    >
      复制 @mention
    </ContextMenuItem>
    <ContextMenuItem
      icon={<Copy />}
      onSelect={() => void controller.copy(node.id, '已复制 Node ID')}
    >
      复制 Node ID
    </ContextMenuItem>
    {node.session_id && (
      <ContextMenuItem
        icon={<Copy />}
        onSelect={() => void controller.copy(node.session_id ?? '', '已复制 Session ID')}
      >
        复制 Session ID
      </ContextMenuItem>
    )}
    <ContextMenuSeparator />
    {isRunning ? (
      <>
        <ContextMenuItem icon={<RotateCw />} onSelect={() => controller.restart(node)}>
          重启
        </ContextMenuItem>
        <ContextMenuItem icon={<Square />} onSelect={() => controller.stop(node)}>
          停止
        </ContextMenuItem>
      </>
    ) : (
      <ContextMenuItem icon={<Play />} onSelect={() => controller.start(node)}>
        启动
      </ContextMenuItem>
    )}
    <ContextMenuSeparator />
    <ContextMenuItem icon={<Trash2 />} danger onSelect={() => controller.remove(node)}>
      删除
    </ContextMenuItem>
  </>
)

const renderRowBadge = (
  node: AgentNode,
  interaction: NodeInteractionState | undefined,
  isDropInside: boolean,
  dropLabel: string
) => {
  if (isDropInside) {
    return (
      <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-accent-ink">
        {dropLabel}
      </span>
    )
  }
  const interactionBadge = <InteractionBadge interaction={interaction} />
  const unreadBadge =
    node.unread_count > 0 ? (
      <Badge size="xs" tone="accent">
        {formatBadgeCount(node.unread_count)}
      </Badge>
    ) : null
  if (!interaction && !unreadBadge) return undefined
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {interactionBadge}
      {unreadBadge}
    </span>
  )
}

export const OrgTreeNode = memo(function OrgTreeNode({
  node,
  interaction,
  controller,
  depth,
  hasChildren,
  expanded,
  isSelected,
  isEditing,
  editValue,
  dragEnabled,
  isDragging,
  activeDrop,
  children,
}: OrgTreeNodeProps) {
  const isRunning =
    node.status === 'running' || node.status === 'idle' || node.status === 'starting'
  const isDropInside = activeDrop === 'inside'
  const role = resolveTopologyRole(node, hasChildren)

  return (
    <div>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <TreeItem
            data-node-id={node.id}
            data-node-role={node.role}
            data-parent-id={node.parent_id ?? ''}
            data-sort-order={node.sort_order}
            data-drop-target={isDropInside ? 'true' : undefined}
            data-drop-position={activeDrop ?? undefined}
            dropIndicator={activeDrop === 'before' || activeDrop === 'after' ? activeDrop : null}
            draggable={dragEnabled && !isEditing}
            onDragStart={(e) => {
              if (!dragEnabled || isEditing) {
                e.preventDefault()
                return
              }
              controller.beginDrag(node, e)
            }}
            onDragOver={(e) => {
              if (dragEnabled) controller.hoverDrag(node, hasChildren, expanded, e)
            }}
            onDragLeave={(e) => {
              if (dragEnabled) controller.leaveDrag(node.id, e)
            }}
            onDrop={(e) => {
              if (dragEnabled) controller.dropDrag(node, e)
            }}
            onDragEnd={dragEnabled ? controller.endDrag : undefined}
            className={cn(
              isDragging && 'opacity-45',
              isDropInside && 'bg-accent-soft/80 text-ink ring-2 ring-inset ring-accent'
            )}
            depth={depth}
            selected={isSelected}
            hasChildren={hasChildren}
            expanded={expanded}
            onToggleExpand={() => controller.toggleCollapse(node.id)}
            onSelect={() => controller.select(node.id)}
            onPointerDownCapture={(e) => controller.trackPress(node.id, e)}
            onDoubleClick={(e) => controller.maybeRename(node, isEditing, e)}
            onKeyDown={(e) => {
              if (e.key === 'F2' && !isEditing) {
                e.preventDefault()
                controller.startRename(node)
              }
            }}
            icon={
              <CliIcon
                presetId={node.preset_id}
                presets={controller.presets}
                startupCommand={node.startup_command}
                size={19}
              />
            }
            label={
              <span className="flex min-w-0 items-center gap-1">
                <span className="truncate">{node.name}</span>
                {role === 'leader' && <RoleBadge role={role} size={13} />}
              </span>
            }
            editing={isEditing}
            editValue={editValue}
            onEditChange={controller.updateDraftName}
            onEditCommit={() => controller.commitRename(node)}
            onEditCancel={() => controller.cancelRename(node.id)}
            actions={
              <IconButton
                size="xs"
                draggable={false}
                tooltip="招聘子 Agent"
                tooltipSide="right"
                onClick={(e) => {
                  e.stopPropagation()
                  controller.recruit(node)
                }}
              >
                <UserPlus />
              </IconButton>
            }
            badge={renderRowBadge(node, interaction, isDropInside, '移至其下')}
            trailing={
              <StatusDot
                status={resolveNodeDotStatus(node)}
                size="sm"
                title={formatNodeStatusLabel(node)}
              />
            }
          />
        </ContextMenuTrigger>

        <ContextMenuContent className="min-w-[192px]" onCloseAutoFocus={controller.closeMenu}>
          <NodeMenuItems node={node} isRunning={isRunning} controller={controller} />
        </ContextMenuContent>
      </ContextMenu>

      {hasChildren && expanded && (
        // biome-ignore lint/a11y/useSemanticElements: ARIA treeview pattern requires role="group" for nested levels
        <div role="group">{children}</div>
      )}
    </div>
  )
})
