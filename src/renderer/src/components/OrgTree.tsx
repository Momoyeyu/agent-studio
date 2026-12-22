import { type KeyboardEvent, memo, useMemo, useRef } from 'react'
import { Button, cn, useCopy } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import { useOrgTreeDrag } from '../hooks/useOrgTreeDrag.ts'
import { useOrgTreeRename } from '../hooks/useOrgTreeRename.ts'
import {
  OrgTreeNode,
  type OrgTreeParentHandlers,
  type OrgTreeRowController,
} from './OrgTreeNode.tsx'
import { buildOrgTreeIndex, type OrgTreeIndex } from './org-tree-dnd.ts'
import type { OrgTreeFilterResult } from './org-tree-filter.ts'

interface OrgTreeProps extends OrgTreeParentHandlers {
  nodes: AgentNode[]
  presets: CommandPreset[]
  interactionsByNode?: Record<string, NodeInteractionState>
  rootNodeId?: string
  selectedNodeId: string | null
  filter: OrgTreeFilterResult
  collapsed: ReadonlySet<string>
  expandNode: (id: string) => void
  toggleCollapse: (id: string) => void
  onClearFilter: () => void
}

const EMPTY_INTERACTIONS: Record<string, NodeInteractionState> = {}

const useOrgTreeIndex = (nodes: AgentNode[], rootNodeId: string | undefined) => {
  const cacheRef = useRef<OrgTreeIndex | null>(null)
  const index = useMemo(() => {
    const next = buildOrgTreeIndex(nodes, rootNodeId, cacheRef.current)
    cacheRef.current = next
    return next
  }, [nodes, rootNodeId])
  const indexRef = useRef(index)
  indexRef.current = index
  return { index, indexRef }
}

const RootDropZone = ({
  active,
  onHover,
  onLeave,
  onDrop,
}: {
  active: boolean
  onHover: (event: React.DragEvent) => void
  onLeave: (event: React.DragEvent) => void
  onDrop: (event: React.DragEvent) => void
}) => (
  // biome-ignore lint/a11y/noStaticElementInteractions: HTML5 drag-and-drop zone for promoting nodes to top-level roots
  <div
    onDragOver={onHover}
    onDragLeave={onLeave}
    onDrop={onDrop}
    className={cn(
      'relative mx-2 flex min-h-[56px] items-center justify-center rounded border border-dashed border-line/70 transition-colors',
      active && 'bg-accent-soft/70 ring-1 ring-accent'
    )}
  >
    {active && (
      <span className="pointer-events-none rounded-full bg-accent px-2 py-0.5 text-[10.5px] leading-none font-medium text-accent-ink">
        提升为顶层节点
      </span>
    )}
  </div>
)

interface BranchRenderContext {
  index: OrgTreeIndex
  filter: OrgTreeFilterResult
  collapsed: ReadonlySet<string>
  selectedNodeId: string | null
  interactionsByNode: Record<string, NodeInteractionState>
  controller: OrgTreeRowController
  dragEnabled: boolean
  draggingId: string | null
  dropTarget: ReturnType<typeof useOrgTreeDrag>['dropTarget']
  renamingId: string | null
  draftName: string
}

const renderTreeBranch = (
  node: AgentNode,
  depth: number,
  ancestorPath: string,
  ctx: BranchRenderContext
): React.ReactNode => {
  if (ancestorPath.includes(`/${node.id}/`)) return null
  if (ctx.filter.visibleIds && !ctx.filter.visibleIds.has(node.id)) return null
  const nextPath = `${ancestorPath}${node.id}/`
  const children = ctx.index.childrenByParent.get(node.id)
  const hasChildren = Boolean(children && children.length > 0)
  const autoExpanded = ctx.filter.autoExpandIds?.has(node.id) === true
  const expanded = autoExpanded || !ctx.collapsed.has(node.id)
  const isEditing = ctx.renamingId === node.id
  return (
    <OrgTreeNode
      key={node.id}
      node={node}
      interaction={ctx.interactionsByNode[node.id]}
      controller={ctx.controller}
      depth={depth}
      hasChildren={hasChildren}
      expanded={expanded}
      autoExpanded={autoExpanded}
      matchesSearch={ctx.filter.matchedIds?.has(node.id) === true}
      isSelected={ctx.selectedNodeId === node.id}
      isEditing={isEditing}
      editValue={isEditing ? ctx.draftName : ''}
      dragEnabled={ctx.dragEnabled}
      isDragging={ctx.dragEnabled && ctx.draggingId === node.id}
      isDropTarget={
        ctx.dragEnabled && ctx.dropTarget?.kind === 'node' && ctx.dropTarget.id === node.id
      }
    >
      {hasChildren &&
        expanded &&
        children?.map((child) => renderTreeBranch(child, depth + 1, nextPath, ctx))}
    </OrgTreeNode>
  )
}

const navigateTreeRows = (event: KeyboardEvent<HTMLDivElement>) => {
  if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'treeitem')
    return
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'))
  const index = rows.indexOf(event.target)
  let next = index + (event.key === 'ArrowDown' ? 1 : -1)
  if (event.key === 'Home') next = 0
  if (event.key === 'End') next = rows.length - 1
  event.preventDefault()
  rows[next]?.focus()
}

const EmptyFilterNotice = ({ onClearFilter }: { onClearFilter: () => void }) => (
  <div className="flex flex-col items-center gap-2 px-4 py-8 text-center select-none">
    <p className="text-[12.5px] text-muted">没有匹配的 Agent</p>
    <Button variant="ghost" size="sm" onClick={onClearFilter} className="h-7 text-[12px]">
      清除筛选
    </Button>
  </div>
)

export const OrgTree = memo(function OrgTree({
  nodes,
  presets,
  interactionsByNode = EMPTY_INTERACTIONS,
  rootNodeId,
  selectedNodeId,
  filter,
  collapsed,
  expandNode,
  toggleCollapse,
  onClearFilter,
  ...parentHandlers
}: OrgTreeProps) {
  const { copy } = useCopy()
  const handlersRef = useRef<OrgTreeParentHandlers>(parentHandlers)
  handlersRef.current = parentHandlers
  const { index, indexRef } = useOrgTreeIndex(nodes, rootNodeId)
  const drag = useOrgTreeDrag(indexRef, handlersRef, expandNode)
  const isDraggingRef = useRef(false)
  isDraggingRef.current = drag.draggingIdRef.current !== null || drag.draggingId !== null
  const rename = useOrgTreeRename(handlersRef, isDraggingRef)
  const dragEnabled = !filter.active

  const controller = useMemo<OrgTreeRowController>(
    () => ({
      presets,
      ...drag.handlers,
      ...rename.handlers,
      toggleCollapse,
      select: (id) => handlersRef.current.onSelect(id),
      recruit: (node) => handlersRef.current.onRecruit(node),
      openSettings: (node) => handlersRef.current.onOpenSettings(node),
      handoff: (node) => handlersRef.current.onHandoffNode(node),
      history: (node) => handlersRef.current.onOpenHistory(node),
      native: (node) => handlersRef.current.onOpenNative(node),
      restart: (node) => handlersRef.current.onRestart(node),
      remove: (node) => handlersRef.current.onDelete(node),
      copy,
    }),
    [presets, drag.handlers, rename.handlers, toggleCollapse, copy]
  )

  if (filter.active && filter.matchCount === 0) {
    return <EmptyFilterNotice onClearFilter={onClearFilter} />
  }

  const branchCtx: BranchRenderContext = {
    index,
    filter,
    collapsed,
    selectedNodeId,
    interactionsByNode,
    controller,
    dragEnabled,
    draggingId: drag.draggingId,
    dropTarget: drag.dropTarget,
    renamingId: rename.renamingId,
    draftName: rename.draftName,
  }
  const isDragging = dragEnabled && drag.draggingId !== null
  const isRootDropActive = dragEnabled && drag.dropTarget?.kind === 'root'

  return (
    <div className="@container/org flex flex-col">
      <div
        ref={rename.treeRef}
        role="tree"
        aria-label="Agent 组织树"
        onKeyDown={navigateTreeRows}
        className="flex flex-col gap-0.5 px-1 py-0.5"
      >
        {index.roots.map((root) => renderTreeBranch(root, 0, '/', branchCtx))}
      </div>
      {isDragging && (
        <RootDropZone
          active={isRootDropActive}
          onHover={(e) => dragEnabled && drag.handlers.hoverRootZone(e)}
          onLeave={(e) => dragEnabled && drag.handlers.leaveDrag(null, e)}
          onDrop={(e) => dragEnabled && drag.handlers.dropRootZone(e)}
        />
      )}
    </div>
  )
})
