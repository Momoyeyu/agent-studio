import {
  ArrowLeftRight,
  AtSign,
  Copy,
  MessageCircleQuestion,
  MessageSquareWarning,
  Pencil,
  Play,
  RotateCw,
  Square,
  Trash2,
  UserPlus,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  cn,
  IconButton,
  StatusDot,
  TreeItem,
  useToast,
} from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NodeInteractionState,
  NodeMovePosition,
} from '../../../shared/types.ts'
import { CliIcon, RoleBadge } from './icons.tsx'
import {
  isTreeRenameTarget,
  resolveRenameCommit,
  shouldStartTreeRename,
} from './org-tree-interactions.ts'

interface OrgTreeProps {
  nodes: AgentNode[]
  presets: CommandPreset[]
  interactionsByNode?: Record<string, NodeInteractionState>
  rootNodeId?: string
  selectedNodeId: string | null
  onSelect: (id: string) => void
  onRecruit: (node: AgentNode) => void
  onSwitchAgent: (node: AgentNode) => void
  onRename: (node: AgentNode, name: string) => Promise<void>
  onMove: (node: AgentNode, target: AgentNode, position: NodeMovePosition) => Promise<void>
  onStart: (node: AgentNode) => void
  onRestart: (node: AgentNode) => void
  onStop: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}

interface DropIndicator {
  targetId: string
  position: NodeMovePosition
}

const DRAG_MIME = 'application/x-agent-studio-node'

const errorMessage = (err: unknown) => {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim()
}

export const OrgTree = ({
  nodes,
  presets,
  interactionsByNode = {},
  rootNodeId,
  selectedNodeId,
  onSelect,
  onRecruit,
  onSwitchAgent,
  onRename,
  onMove,
  onStart,
  onRestart,
  onStop,
  onDelete,
}: OrgTreeProps) => {
  const toast = useToast()
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const renameFromMenuRef = useRef<string | null>(null)
  const draftNameRef = useRef('')
  const renameSubmittingIdRef = useRef<string | null>(null)
  const lastExcludedPressRef = useRef<{ nodeId: string; time: number } | null>(null)
  const draggingIdRef = useRef<string | null>(null)
  const dropIndicatorRef = useRef<DropIndicator | null>(null)
  const hoverExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearHoverExpand = useCallback(() => {
    if (hoverExpandTimerRef.current !== null) {
      clearTimeout(hoverExpandTimerRef.current)
      hoverExpandTimerRef.current = null
    }
  }, [])

  useEffect(() => clearHoverExpand, [clearHoverExpand])

  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])

  const childrenByParent = useMemo(() => {
    const map = new Map<string | null, AgentNode[]>()
    for (const node of nodes) {
      const list = map.get(node.parent_id) ?? []
      list.push(node)
      map.set(node.parent_id, list)
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at)
    }
    return map
  }, [nodes])

  const roots = useMemo(() => {
    const topLevel = nodes.filter((n) => n.parent_id === null)
    if (topLevel.length > 0) return topLevel
    return rootNodeId ? nodes.filter((n) => n.id === rootNodeId) : []
  }, [nodes, rootNodeId])

  const isDescendant = useCallback(
    (ancestorId: string, candidateId: string): boolean => {
      const seen = new Set<string>()
      let cursor: AgentNode | undefined = nodeById.get(candidateId)
      while (cursor && !seen.has(cursor.id)) {
        if (cursor.id === ancestorId) return true
        seen.add(cursor.id)
        cursor = cursor.parent_id ? nodeById.get(cursor.parent_id) : undefined
      }
      return false
    },
    [nodeById]
  )

  const canDrop = useCallback(
    (sourceId: string | null, targetId: string, position: NodeMovePosition): boolean => {
      if (!sourceId || sourceId === targetId) return false
      const source = nodeById.get(sourceId)
      const target = nodeById.get(targetId)
      if (!source || !target) return false

      if (position === 'inside') {
        if (source.parent_id === target.id) return false
        if (source.parent_id === null) return true
        return !isDescendant(source.id, target.id)
      }

      // Sibling reorder / cross-parent slot insert (`before` / `after`)
      if (source.parent_id === null || target.parent_id === null) return false
      if (source.parent_id !== target.parent_id && isDescendant(source.id, target.parent_id)) {
        return false
      }
      if (source.parent_id === target.parent_id) {
        const siblings = childrenByParent.get(target.parent_id) ?? []
        const srcIdx = siblings.findIndex((n) => n.id === source.id)
        const dstIdx = siblings.findIndex((n) => n.id === target.id)
        if (srcIdx === -1 || dstIdx === -1) return false
        if (position === 'before' && srcIdx === dstIdx - 1) return false
        if (position === 'after' && srcIdx === dstIdx + 1) return false
      }
      return true
    },
    [nodeById, childrenByParent, isDescendant]
  )

  const resolveDropPosition = useCallback(
    (
      sourceId: string | null,
      target: AgentNode,
      clientY: number,
      rect: DOMRect
    ): NodeMovePosition | null => {
      if (!sourceId || sourceId === target.id) return null
      const source = nodeById.get(sourceId)
      if (!source) return null

      // Dragging root Boss or hovering root Boss always means reparent/promote (`inside`).
      if (source.parent_id === null || target.parent_id === null) {
        return canDrop(sourceId, target.id, 'inside') ? 'inside' : null
      }

      const ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5
      let preferred: NodeMovePosition = 'inside'
      if (ratio < 0.28) preferred = 'before'
      else if (ratio > 0.72) preferred = 'after'

      if (canDrop(sourceId, target.id, preferred)) return preferred
      // If hovering the shared boundary of adjacent siblings (no-op reorder), fall back to `inside` if valid.
      if (preferred !== 'inside' && canDrop(sourceId, target.id, 'inside')) return 'inside'
      return null
    },
    [nodeById, canDrop]
  )

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const focusRenameInput = useCallback((nodeId: string) => {
    const input = treeRef.current?.querySelector<HTMLInputElement>(
      `[data-node-id="${nodeId}"] input[aria-label="Rename"]`
    )
    if (input) {
      input.focus({ preventScroll: true })
      input.select()
    }
  }, [])

  const startRename = (node: AgentNode) => {
    if (renamingId === node.id) return
    draftNameRef.current = node.name
    setDraftName(node.name)
    setRenamingId(node.id)
  }

  const updateDraftName = (value: string) => {
    draftNameRef.current = value
    setDraftName(value)
  }

  const cancelRename = (nodeId: string) => {
    renameFromMenuRef.current = null
    setRenamingId((current) => (current === nodeId ? null : current))
  }

  const commitRename = async (node: AgentNode) => {
    if (renameSubmittingIdRef.current === node.id) return
    const next = resolveRenameCommit(node.name, draftNameRef.current)
    renameFromMenuRef.current = null
    setRenamingId((current) => (current === node.id ? null : current))
    if (!next) return
    renameSubmittingIdRef.current = node.id
    try {
      await onRename(node, next)
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      if (renameSubmittingIdRef.current === node.id) renameSubmittingIdRef.current = null
    }
  }

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(`已复制 ${label}`)
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  const updateDropIndicator = useCallback((next: DropIndicator | null) => {
    dropIndicatorRef.current = next
    setDropIndicator((prev) => {
      if (prev?.targetId === next?.targetId && prev?.position === next?.position) return prev
      return next
    })
  }, [])

  const resetDragState = useCallback(() => {
    clearHoverExpand()
    draggingIdRef.current = null
    dropIndicatorRef.current = null
    setDraggingId(null)
    setDropIndicator(null)
  }, [clearHoverExpand])

  const draggingNode = draggingId ? (nodeById.get(draggingId) ?? null) : null

  const renderNode = (node: AgentNode, depth: number, visited: Set<string>): React.ReactNode => {
    if (visited.has(node.id)) return null
    const nextVisited = new Set(visited)
    nextVisited.add(node.id)

    const children = childrenByParent.get(node.id) ?? []
    const hasChildren = children.length > 0
    const expanded = !collapsed.has(node.id)
    const isRunning =
      node.status === 'running' || node.status === 'idle' || node.status === 'starting'
    const isRoot = node.parent_id === null
    const isSelected = node.id === selectedNodeId
    const isEditing = renamingId === node.id
    const isDragging = draggingId === node.id
    const activeDrop = dropIndicator?.targetId === node.id ? dropIndicator.position : null
    const isDropInside = activeDrop === 'inside'
    const dropLabel = draggingNode?.parent_id === null ? '设为顶层 Boss' : '移至其下'
    const interaction = interactionsByNode[node.id]
    const interactionTitle = interaction
      ? interaction.escalated_to_user
        ? `需要你决策：${interaction.escalation_note?.trim() || interaction.label}`
        : `等待交互：${interaction.label}`
      : undefined
    const interactionBadge = interaction ? (
      interaction.escalated_to_user ? (
        <span
          data-node-interaction={interaction.kind}
          data-interaction-escalated="true"
          title={interactionTitle}
          className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-warning/15 px-1.5 text-[10.5px] leading-none font-medium text-ink ring-1 ring-inset ring-warning/30"
        >
          <MessageSquareWarning
            size={11}
            strokeWidth={2}
            aria-hidden="true"
            className="shrink-0 text-warning"
          />
          <span aria-hidden="true">需决策</span>
          <span className="sr-only">{interactionTitle}</span>
        </span>
      ) : (
        <span
          data-node-interaction={interaction.kind}
          data-interaction-escalated="false"
          title={interactionTitle}
          className="inline-flex shrink-0 items-center text-muted"
        >
          <MessageCircleQuestion
            size={13}
            strokeWidth={1.75}
            aria-hidden="true"
            className="shrink-0"
          />
          <span className="sr-only">{interactionTitle}</span>
        </span>
      )
    ) : null
    const unreadBadge =
      !isDropInside && node.unread_count > 0 ? (
        <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[11px] leading-none font-medium text-accent">
          {node.unread_count}
        </span>
      ) : null

    return (
      <div key={node.id}>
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
              draggable={!isEditing}
              onDragStart={(e) => {
                if (isEditing) {
                  e.preventDefault()
                  return
                }
                draggingIdRef.current = node.id
                setDraggingId(node.id)
                updateDropIndicator(null)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData(DRAG_MIME, node.id)
                e.dataTransfer.setData('text/plain', node.id)
              }}
              onDragOver={(e) => {
                const sourceId = draggingIdRef.current
                const rect = e.currentTarget.getBoundingClientRect()
                const position = resolveDropPosition(sourceId, node, e.clientY, rect)
                if (!position) {
                  if (dropIndicatorRef.current?.targetId === node.id) {
                    updateDropIndicator(null)
                    clearHoverExpand()
                  }
                  return
                }
                e.preventDefault()
                e.stopPropagation()
                e.dataTransfer.dropEffect = 'move'
                const prev = dropIndicatorRef.current
                if (prev?.targetId !== node.id || prev?.position !== position) {
                  updateDropIndicator({ targetId: node.id, position })
                  clearHoverExpand()
                  if (position === 'inside' && hasChildren && !expanded) {
                    hoverExpandTimerRef.current = setTimeout(() => {
                      setCollapsed((old) => {
                        if (!old.has(node.id)) return old
                        const next = new Set(old)
                        next.delete(node.id)
                        return next
                      })
                    }, 500)
                  }
                }
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
                if (dropIndicatorRef.current?.targetId === node.id) updateDropIndicator(null)
                clearHoverExpand()
              }}
              onDrop={(e) => {
                e.preventDefault()
                e.stopPropagation()
                const sourceId =
                  draggingIdRef.current ||
                  e.dataTransfer.getData(DRAG_MIME) ||
                  e.dataTransfer.getData('text/plain')
                const rect = e.currentTarget.getBoundingClientRect()
                const position =
                  (dropIndicatorRef.current?.targetId === node.id
                    ? dropIndicatorRef.current.position
                    : null) ?? resolveDropPosition(sourceId, node, e.clientY, rect)
                resetDragState()
                if (!sourceId || !position || !canDrop(sourceId, node.id, position)) return
                const sourceNode = nodeById.get(sourceId)
                if (!sourceNode) return
                if (position === 'inside') {
                  setCollapsed((prev) => {
                    if (!prev.has(node.id)) return prev
                    const next = new Set(prev)
                    next.delete(node.id)
                    return next
                  })
                }
                void onMove(sourceNode, node, position).catch((err) =>
                  toast.error(errorMessage(err))
                )
              }}
              onDragEnd={resetDragState}
              className={cn(
                isDragging && 'opacity-45',
                isDropInside && 'bg-accent-soft/80 text-ink ring-2 ring-inset ring-accent'
              )}
              depth={depth}
              selected={isSelected}
              hasChildren={hasChildren}
              expanded={expanded}
              onToggleExpand={() => toggleCollapse(node.id)}
              onSelect={() => onSelect(node.id)}
              onPointerDownCapture={(e) => {
                if (e.button !== 0) return
                if (!isTreeRenameTarget(e.target, e.currentTarget)) {
                  lastExcludedPressRef.current = { nodeId: node.id, time: Date.now() }
                }
              }}
              onDoubleClick={(e) => {
                const lastExcluded = lastExcludedPressRef.current
                const shouldRename = shouldStartTreeRename({
                  target: e.target,
                  currentTarget: e.currentTarget,
                  isEditing,
                  isDragging: draggingIdRef.current !== null,
                  lastExcludedPressAt: lastExcluded?.nodeId === node.id ? lastExcluded.time : null,
                })
                if (shouldRename) startRename(node)
              }}
              onKeyDown={(e) => {
                if (e.key === 'F2' && !isEditing) {
                  e.preventDefault()
                  startRename(node)
                }
              }}
              icon={
                <CliIcon
                  presetId={node.preset_id}
                  presets={presets}
                  startupCommand={node.startup_command}
                  size={19}
                />
              }
              label={
                <span className="flex min-w-0 items-center gap-1">
                  <span className="truncate">{node.name}</span>
                  {node.role === 'leader' && <RoleBadge role={node.role} size={13} />}
                </span>
              }
              editing={isEditing}
              editValue={draftName}
              onEditChange={updateDraftName}
              onEditCommit={() => void commitRename(node)}
              onEditCancel={() => cancelRename(node.id)}
              actions={
                <IconButton
                  size="xs"
                  draggable={false}
                  tooltip="招聘子节点"
                  tooltipSide="right"
                  onClick={(e) => {
                    e.stopPropagation()
                    onRecruit(node)
                  }}
                >
                  <UserPlus />
                </IconButton>
              }
              badge={
                isDropInside ? (
                  <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-accent-ink">
                    {dropLabel}
                  </span>
                ) : interactionBadge || unreadBadge ? (
                  <span className="flex shrink-0 items-center gap-1.5">
                    {interactionBadge}
                    {unreadBadge}
                  </span>
                ) : undefined
              }
              trailing={<StatusDot status={node.status} size="sm" />}
            />
          </ContextMenuTrigger>

          <ContextMenuContent
            className="min-w-[192px]"
            onCloseAutoFocus={(event) => {
              const targetRenameId = renameFromMenuRef.current
              if (targetRenameId) {
                event.preventDefault()
                renameFromMenuRef.current = null
                requestAnimationFrame(() => focusRenameInput(targetRenameId))
              }
            }}
          >
            <ContextMenuItem icon={<UserPlus />} onSelect={() => onRecruit(node)}>
              招聘子节点
            </ContextMenuItem>
            <ContextMenuItem
              icon={<Pencil />}
              onSelect={() => {
                renameFromMenuRef.current = node.id
                startRename(node)
              }}
            >
              重命名
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              icon={<AtSign />}
              onSelect={() => void copyText(`@${node.name}`, `@${node.name}`)}
            >
              复制 @mention
            </ContextMenuItem>
            <ContextMenuItem icon={<Copy />} onSelect={() => void copyText(node.id, 'Node ID')}>
              复制 Node ID
            </ContextMenuItem>
            {node.session_id && (
              <ContextMenuItem
                icon={<Copy />}
                onSelect={() => void copyText(node.session_id ?? '', 'Session ID')}
              >
                复制 Session ID
              </ContextMenuItem>
            )}
            <ContextMenuItem icon={<ArrowLeftRight />} onSelect={() => onSwitchAgent(node)}>
              切换 / 接力
            </ContextMenuItem>
            <ContextMenuSeparator />
            {isRunning ? (
              <>
                <ContextMenuItem icon={<RotateCw />} onSelect={() => onRestart(node)}>
                  重启
                </ContextMenuItem>
                <ContextMenuItem icon={<Square />} onSelect={() => onStop(node)}>
                  停止
                </ContextMenuItem>
              </>
            ) : (
              <ContextMenuItem icon={<Play />} onSelect={() => onStart(node)}>
                启动
              </ContextMenuItem>
            )}
            {!isRoot && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem icon={<Trash2 />} danger onSelect={() => onDelete(node)}>
                  删除
                </ContextMenuItem>
              </>
            )}
          </ContextMenuContent>
        </ContextMenu>

        {hasChildren && expanded && (
          // biome-ignore lint/a11y/useSemanticElements: ARIA treeview pattern requires role="group" for nested levels
          <div role="group">
            {children.map((child) => renderNode(child, depth + 1, nextVisited))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      ref={treeRef}
      role="tree"
      aria-label="Agent organization"
      className="flex flex-col gap-0.5 px-1.5 py-1.5"
    >
      {roots.map((root) => renderNode(root, 0, new Set()))}
    </div>
  )
}
