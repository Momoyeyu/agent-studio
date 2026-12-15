import { memo, useMemo, useRef } from 'react'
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
  edge,
  active,
  dragging,
  onHover,
  onLeave,
  onDrop,
}: {
  edge: 'before' | 'after'
  active: boolean
  dragging: boolean
  onHover: (event: React.DragEvent) => void
  onLeave: (event: React.DragEvent) => void
  onDrop: (event: React.DragEvent) => void
}) => (
  // biome-ignore lint/a11y/noStaticElementInteractions: HTML5 drag-and-drop strip for promoting nodes to top-level roots
  <div
    onDragOver={onHover}
    onDragLeave={onLeave}
    onDrop={onDrop}
    className={cn(
      'relative mx-2 flex items-center justify-center rounded transition-colors',
      edge === 'before' ? 'h-2.5' : 'min-h-[56px] flex-1',
      dragging && edge === 'after' && 'border border-dashed border-line/70',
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
  dropIndicator: ReturnType<typeof useOrgTreeDrag>['dropIndicator']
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
  const expanded = ctx.filter.autoExpandIds?.has(node.id) ? true : !ctx.collapsed.has(node.id)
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
      isSelected={ctx.selectedNodeId === node.id}
      isEditing={isEditing}
      editValue={isEditing ? ctx.draftName : ''}
      dragEnabled={ctx.dragEnabled}
      isDragging={ctx.dragEnabled && ctx.draggingId === node.id}
      activeDrop={
        ctx.dragEnabled && ctx.dropIndicator?.targetId === node.id
          ? ctx.dropIndicator.position
          : null
      }
    >
      {hasChildren &&
        expanded &&
        children?.map((child) => renderTreeBranch(child, depth + 1, nextPath, ctx))}
    </OrgTreeNode>
  )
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
      restart: (node) => handlersRef.current.onRestart(node),
      stop: (node) => handlersRef.current.onStop(node),
      start: (node) => handlersRef.current.onStart(node),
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
    dropIndicator: drag.dropIndicator,
    renamingId: rename.renamingId,
    draftName: rename.draftName,
  }
  const isDragging = dragEnabled && drag.draggingId !== null
  const rootDropPosition =
    dragEnabled && drag.dropIndicator?.targetId === null ? drag.dropIndicator.position : null

  return (
    <div className="flex min-h-full flex-col">
      <RootDropZone
        edge="before"
        dragging={isDragging}
        active={rootDropPosition === 'before'}
        onHover={(e) => dragEnabled && drag.handlers.hoverRootZone('before', e)}
        onLeave={(e) => dragEnabled && drag.handlers.leaveDrag(null, e)}
        onDrop={(e) => dragEnabled && drag.handlers.dropRootZone('before', e)}
      />
      <div
        ref={rename.treeRef}
        role="tree"
        aria-label="Agent organization"
        className="flex flex-col gap-0.5 px-1.5 py-0.5"
      >
        {index.roots.map((root) => renderTreeBranch(root, 0, '/', branchCtx))}
      </div>
      <RootDropZone
        edge="after"
        dragging={isDragging}
        active={rootDropPosition === 'after'}
        onHover={(e) => dragEnabled && drag.handlers.hoverRootZone('after', e)}
        onLeave={(e) => dragEnabled && drag.handlers.leaveDrag(null, e)}
        onDrop={(e) => dragEnabled && drag.handlers.dropRootZone('after', e)}
      />
    </div>
  )
})
