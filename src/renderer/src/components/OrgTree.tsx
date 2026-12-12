import { useCallback, useMemo, useRef, useState } from 'react'
import { useCopy } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import { useOrgTreeDrag } from '../hooks/useOrgTreeDrag.ts'
import { useOrgTreeRename } from '../hooks/useOrgTreeRename.ts'
import {
  OrgTreeNode,
  type OrgTreeParentHandlers,
  type OrgTreeRowController,
} from './OrgTreeNode.tsx'
import { buildOrgTreeIndex, type OrgTreeIndex } from './org-tree-dnd.ts'

interface OrgTreeProps extends OrgTreeParentHandlers {
  nodes: AgentNode[]
  presets: CommandPreset[]
  interactionsByNode?: Record<string, NodeInteractionState>
  rootNodeId?: string
  selectedNodeId: string | null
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

const useCollapsibleTree = () => {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const expandNode = useCallback((id: string) => {
    setCollapsed((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }, [])
  const toggleCollapse = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  return { collapsed, expandNode, toggleCollapse }
}

export const OrgTree = ({
  nodes,
  presets,
  interactionsByNode = EMPTY_INTERACTIONS,
  rootNodeId,
  selectedNodeId,
  ...parentHandlers
}: OrgTreeProps) => {
  const { copy } = useCopy()
  const handlersRef = useRef<OrgTreeParentHandlers>(parentHandlers)
  handlersRef.current = parentHandlers
  const { index, indexRef } = useOrgTreeIndex(nodes, rootNodeId)
  const { collapsed, expandNode, toggleCollapse } = useCollapsibleTree()
  const drag = useOrgTreeDrag(indexRef, handlersRef, expandNode)
  const isDraggingRef = useRef(false)
  isDraggingRef.current = drag.draggingIdRef.current !== null || drag.draggingId !== null
  const rename = useOrgTreeRename(handlersRef, isDraggingRef)

  const controller = useMemo<OrgTreeRowController>(
    () => ({
      presets,
      ...drag.handlers,
      ...rename.handlers,
      toggleCollapse,
      select: (id) => handlersRef.current.onSelect(id),
      recruit: (node) => handlersRef.current.onRecruit(node),
      handoff: (node) => handlersRef.current.onHandoffNode(node),
      restart: (node) => handlersRef.current.onRestart(node),
      stop: (node) => handlersRef.current.onStop(node),
      start: (node) => handlersRef.current.onStart(node),
      remove: (node) => handlersRef.current.onDelete(node),
      copy,
    }),
    [presets, drag.handlers, rename.handlers, toggleCollapse, copy]
  )

  const draggingRoot = Boolean(
    drag.draggingId && index.nodesById.get(drag.draggingId)?.parent_id === null
  )
  const renderBranch = (node: AgentNode, depth: number, ancestorPath: string): React.ReactNode => {
    if (ancestorPath.includes(`/${node.id}/`)) return null
    const nextPath = `${ancestorPath}${node.id}/`
    const children = index.childrenByParent.get(node.id)
    const hasChildren = Boolean(children && children.length > 0)
    const expanded = !collapsed.has(node.id)
    const isEditing = rename.renamingId === node.id
    return (
      <OrgTreeNode
        key={node.id}
        node={node}
        interaction={interactionsByNode[node.id]}
        controller={controller}
        depth={depth}
        hasChildren={hasChildren}
        expanded={expanded}
        isSelected={selectedNodeId === node.id}
        isEditing={isEditing}
        editValue={isEditing ? rename.draftName : ''}
        isDragging={drag.draggingId === node.id}
        activeDrop={drag.dropIndicator?.targetId === node.id ? drag.dropIndicator.position : null}
        draggingRoot={draggingRoot}
      >
        {hasChildren &&
          expanded &&
          children?.map((child) => renderBranch(child, depth + 1, nextPath))}
      </OrgTreeNode>
    )
  }

  return (
    <div
      ref={rename.treeRef}
      role="tree"
      aria-label="Agent organization"
      className="flex flex-col gap-0.5 px-1.5 py-1.5"
    >
      {index.roots.map((root) => renderBranch(root, 0, '/'))}
    </div>
  )
}
