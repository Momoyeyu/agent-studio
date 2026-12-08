import { AtSign, Copy, Link2, Pencil, Play, RotateCw, Square, Trash2, UserPlus } from 'lucide-react'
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
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import { CliIcon, RoleBadge } from './icons.tsx'

interface OrgTreeProps {
  nodes: AgentNode[]
  presets: CommandPreset[]
  rootNodeId?: string
  selectedNodeId: string | null
  onSelect: (id: string) => void
  onRecruit: (node: AgentNode) => void
  onBindSession: (node: AgentNode) => void
  onRename: (node: AgentNode, name: string) => Promise<void>
  onMove: (node: AgentNode, targetParent: AgentNode) => Promise<void>
  onStart: (node: AgentNode) => void
  onRestart: (node: AgentNode) => void
  onStop: (node: AgentNode) => void
  onDelete: (node: AgentNode) => void
}

const DRAG_MIME = 'application/x-agent-studio-node'

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

export const OrgTree = ({
  nodes,
  presets,
  rootNodeId,
  selectedNodeId,
  onSelect,
  onRecruit,
  onBindSession,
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
  const [dropTargetId, setDropTargetId] = useState<string | null>(null)
  const renameFromMenuRef = useRef(false)
  const draggingIdRef = useRef<string | null>(null)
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
    return map
  }, [nodes])

  const roots = useMemo(() => {
    const topLevel = nodes.filter((n) => n.parent_id === null)
    if (topLevel.length > 0) return topLevel
    return rootNodeId ? nodes.filter((n) => n.id === rootNodeId) : []
  }, [nodes, rootNodeId])

  const canDropOn = useCallback(
    (sourceId: string | null, targetId: string): boolean => {
      if (!sourceId || sourceId === targetId) return false
      const source = nodeById.get(sourceId)
      const target = nodeById.get(targetId)
      if (!source || !target) return false
      if (source.parent_id === target.id) return false
      if (source.parent_id === null) return true

      // Guard against moving a non-root node under one of its own descendants.
      const seen = new Set<string>()
      let cursor: AgentNode | undefined = target
      while (cursor && !seen.has(cursor.id)) {
        if (cursor.id === source.id) return false
        seen.add(cursor.id)
        cursor = cursor.parent_id ? nodeById.get(cursor.parent_id) : undefined
      }
      return true
    },
    [nodeById]
  )

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const startRename = (node: AgentNode) => {
    setRenamingId(node.id)
    setDraftName(node.name)
  }

  const commitRename = async (node: AgentNode) => {
    const next = draftName.trim()
    setRenamingId(null)
    if (!next || next === node.name) return
    try {
      await onRename(node, next)
    } catch (err) {
      toast.error(errorMessage(err))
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

  const resetDragState = useCallback(() => {
    clearHoverExpand()
    draggingIdRef.current = null
    setDraggingId(null)
    setDropTargetId(null)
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
    const isDropTarget = dropTargetId === node.id
    const dropLabel = draggingNode?.parent_id === null ? '设为根 Leader' : '移至其下'

    return (
      <div key={node.id}>
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <TreeItem
              data-node-id={node.id}
              data-node-role={node.role}
              data-parent-id={node.parent_id ?? ''}
              data-drop-target={isDropTarget ? 'true' : undefined}
              draggable={!isEditing}
              onDragStart={(e) => {
                if (isEditing) {
                  e.preventDefault()
                  return
                }
                draggingIdRef.current = node.id
                setDraggingId(node.id)
                setDropTargetId(null)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData(DRAG_MIME, node.id)
                e.dataTransfer.setData('text/plain', node.id)
              }}
              onDragOver={(e) => {
                const sourceId = draggingIdRef.current
                if (!canDropOn(sourceId, node.id)) return
                e.preventDefault()
                e.stopPropagation()
                e.dataTransfer.dropEffect = 'move'
                if (dropTargetId !== node.id) {
                  setDropTargetId(node.id)
                  clearHoverExpand()
                  if (hasChildren && !expanded) {
                    hoverExpandTimerRef.current = setTimeout(() => {
                      setCollapsed((prev) => {
                        if (!prev.has(node.id)) return prev
                        const next = new Set(prev)
                        next.delete(node.id)
                        return next
                      })
                    }, 500)
                  }
                }
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
                if (dropTargetId === node.id) setDropTargetId(null)
                clearHoverExpand()
              }}
              onDrop={(e) => {
                e.preventDefault()
                e.stopPropagation()
                const sourceId =
                  draggingIdRef.current ||
                  e.dataTransfer.getData(DRAG_MIME) ||
                  e.dataTransfer.getData('text/plain')
                resetDragState()
                if (!sourceId || !canDropOn(sourceId, node.id)) return
                const sourceNode = nodeById.get(sourceId)
                if (!sourceNode) return
                setCollapsed((prev) => {
                  if (!prev.has(node.id)) return prev
                  const next = new Set(prev)
                  next.delete(node.id)
                  return next
                })
                void onMove(sourceNode, node).catch((err) => toast.error(errorMessage(err)))
              }}
              onDragEnd={resetDragState}
              className={cn(
                isDragging && 'opacity-45',
                isDropTarget && 'bg-accent-soft/80 text-ink ring-2 ring-inset ring-accent'
              )}
              depth={depth}
              selected={isSelected}
              hasChildren={hasChildren}
              expanded={expanded}
              onToggleExpand={() => toggleCollapse(node.id)}
              onSelect={() => onSelect(node.id)}
              onDoubleClick={() => startRename(node)}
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
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{node.name}</span>
                  {node.role === 'leader' && <RoleBadge role={node.role} size={13} />}
                </span>
              }
              editing={isEditing}
              editValue={draftName}
              onEditChange={setDraftName}
              onEditCommit={() => void commitRename(node)}
              onEditCancel={() => setRenamingId(null)}
              badge={
                isDropTarget ? (
                  <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-accent-ink">
                    {dropLabel}
                  </span>
                ) : node.unread_count > 0 ? (
                  <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[11px] leading-none font-medium text-accent">
                    {node.unread_count}
                  </span>
                ) : undefined
              }
              trailing={
                <>
                  <IconButton
                    size="sm"
                    draggable={false}
                    tooltip="招聘子节点"
                    tooltipSide="right"
                    onClick={(e) => {
                      e.stopPropagation()
                      onRecruit(node)
                    }}
                    className="h-7 w-7 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [&_svg]:h-3.5 [&_svg]:w-3.5"
                  >
                    <UserPlus />
                  </IconButton>
                  <StatusDot status={node.status} size="sm" />
                </>
              }
            />
          </ContextMenuTrigger>

          <ContextMenuContent
            className="min-w-[192px]"
            onCloseAutoFocus={(event) => {
              if (renameFromMenuRef.current) {
                event.preventDefault()
                renameFromMenuRef.current = false
              }
            }}
          >
            <ContextMenuItem icon={<UserPlus />} onSelect={() => onRecruit(node)}>
              招聘子节点
            </ContextMenuItem>
            <ContextMenuItem
              icon={<Pencil />}
              onSelect={() => {
                renameFromMenuRef.current = true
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
            <ContextMenuItem icon={<Link2 />} onSelect={() => onBindSession(node)}>
              {node.session_id ? '修改绑定会话' : '绑定已有会话'}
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
      role="tree"
      aria-label="Agent organization"
      className="flex flex-col gap-0.5 px-1.5 py-1.5"
    >
      {roots.map((root) => renderNode(root, 0, new Set()))}
    </div>
  )
}
