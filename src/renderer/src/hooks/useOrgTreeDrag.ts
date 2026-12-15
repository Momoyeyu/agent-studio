import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode, NodeMovePosition } from '../../../shared/types.ts'
import type { OrgTreeParentHandlers } from '../components/OrgTreeNode.tsx'
import {
  canDropNode,
  DRAG_MIME,
  type DropIndicator,
  type OrgTreeIndex,
  resolveDropPosition,
  resolveRootZonePosition,
} from '../components/org-tree-dnd.ts'

type RootEdge = 'before' | 'after'

const useDropIndicator = () => {
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null)
  const dropIndicatorRef = useRef<DropIndicator | null>(null)
  const updateIndicator = useCallback((next: DropIndicator | null) => {
    dropIndicatorRef.current = next
    setDropIndicator((prev) =>
      prev?.targetId === next?.targetId && prev?.position === next?.position ? prev : next
    )
  }, [])
  return { dropIndicator, dropIndicatorRef, updateIndicator }
}

const readDraggedId = (draggingId: string | null, event: React.DragEvent): string =>
  draggingId || event.dataTransfer.getData(DRAG_MIME) || event.dataTransfer.getData('text/plain')

const readDropSource = (
  index: OrgTreeIndex,
  target: AgentNode,
  event: React.DragEvent,
  draggingId: string | null,
  indicator: DropIndicator | null
) => {
  const sourceId = readDraggedId(draggingId, event)
  const position =
    (indicator?.targetId === target.id ? indicator.position : null) ??
    resolveDropPosition(
      index,
      sourceId,
      target,
      event.clientY,
      event.currentTarget.getBoundingClientRect()
    )
  if (!sourceId || !position || !canDropNode(index, sourceId, target.id, position)) return null
  const source = index.nodesById.get(sourceId)
  return source ? { source, position } : null
}

const readRootDropSource = (
  index: OrgTreeIndex,
  edge: RootEdge,
  event: React.DragEvent,
  draggingId: string | null,
  indicator: DropIndicator | null
): { source: AgentNode; position: NodeMovePosition } | null => {
  const sourceId = readDraggedId(draggingId, event)
  const position =
    (indicator?.targetId === null ? indicator.position : null) ??
    resolveRootZonePosition(index, sourceId, edge)
  if (!sourceId || !position || !canDropNode(index, sourceId, null, position)) return null
  const source = index.nodesById.get(sourceId)
  return source ? { source, position } : null
}

const trackHoverDrop = (
  ctx: {
    indexRef: RefObject<OrgTreeIndex>
    draggingIdRef: RefObject<string | null>
    dropIndicatorRef: RefObject<DropIndicator | null>
    hoverTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
    updateIndicator: (next: DropIndicator | null) => void
    clearHoverTimer: () => void
    expandNode: (nodeId: string) => void
  },
  target: AgentNode,
  hasChildren: boolean,
  expanded: boolean,
  event: React.DragEvent
) => {
  const { indexRef, draggingIdRef, dropIndicatorRef, hoverTimerRef } = ctx
  const rect = event.currentTarget.getBoundingClientRect()
  const position = resolveDropPosition(
    indexRef.current,
    draggingIdRef.current,
    target,
    event.clientY,
    rect
  )
  if (!position) {
    if (dropIndicatorRef.current?.targetId === target.id) {
      ctx.updateIndicator(null)
      ctx.clearHoverTimer()
    }
    return
  }
  event.preventDefault()
  event.stopPropagation()
  event.dataTransfer.dropEffect = 'move'
  const prev = dropIndicatorRef.current
  if (prev?.targetId === target.id && prev.position === position) return
  ctx.updateIndicator({ targetId: target.id, position })
  ctx.clearHoverTimer()
  if (position === 'inside' && hasChildren && !expanded) {
    hoverTimerRef.current = setTimeout(() => ctx.expandNode(target.id), 500)
  }
}

const useRootZoneDrag = (ctx: {
  indexRef: RefObject<OrgTreeIndex>
  draggingIdRef: RefObject<string | null>
  dropIndicatorRef: RefObject<DropIndicator | null>
  handlersRef: RefObject<OrgTreeParentHandlers>
  updateIndicator: (next: DropIndicator | null) => void
  clearHoverTimer: () => void
  endDrag: () => void
  toast: ReturnType<typeof useToast>
}) => {
  const { indexRef, draggingIdRef, dropIndicatorRef, handlersRef } = ctx
  const { updateIndicator, clearHoverTimer, endDrag, toast } = ctx

  const hoverRootZone = useCallback(
    (edge: RootEdge, event: React.DragEvent) => {
      const position = resolveRootZonePosition(indexRef.current, draggingIdRef.current, edge)
      if (!position) {
        if (dropIndicatorRef.current?.targetId === null) updateIndicator(null)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      const prev = dropIndicatorRef.current
      if (prev?.targetId === null && prev.position === position) return
      clearHoverTimer()
      updateIndicator({ targetId: null, position })
    },
    [indexRef, draggingIdRef, dropIndicatorRef, updateIndicator, clearHoverTimer]
  )

  const dropRootZone = useCallback(
    (edge: RootEdge, event: React.DragEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const drop = readRootDropSource(
        indexRef.current,
        edge,
        event,
        draggingIdRef.current,
        dropIndicatorRef.current
      )
      endDrag()
      if (!drop) return
      void handlersRef.current
        .onMove(drop.source, null, drop.position)
        .catch((err) => toast.error(formatErrorMessage(err)))
    },
    [indexRef, draggingIdRef, dropIndicatorRef, endDrag, handlersRef, toast]
  )

  return useMemo(() => ({ hoverRootZone, dropRootZone }), [hoverRootZone, dropRootZone])
}

const useRowDrop = (ctx: {
  indexRef: RefObject<OrgTreeIndex>
  draggingIdRef: RefObject<string | null>
  dropIndicatorRef: RefObject<DropIndicator | null>
  hoverTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  handlersRef: RefObject<OrgTreeParentHandlers>
  updateIndicator: (next: DropIndicator | null) => void
  clearHoverTimer: () => void
  endDrag: () => void
  expandNode: (nodeId: string) => void
  toast: ReturnType<typeof useToast>
}) => {
  const { indexRef, draggingIdRef, dropIndicatorRef, hoverTimerRef, handlersRef } = ctx
  const { updateIndicator, clearHoverTimer, endDrag, expandNode, toast } = ctx

  const hoverDrag = useCallback(
    (target: AgentNode, hasChildren: boolean, expanded: boolean, event: React.DragEvent) =>
      trackHoverDrop(
        {
          indexRef,
          draggingIdRef,
          dropIndicatorRef,
          hoverTimerRef,
          updateIndicator,
          clearHoverTimer,
          expandNode,
        },
        target,
        hasChildren,
        expanded,
        event
      ),
    [
      indexRef,
      draggingIdRef,
      dropIndicatorRef,
      hoverTimerRef,
      updateIndicator,
      clearHoverTimer,
      expandNode,
    ]
  )

  const leaveDrag = useCallback(
    (nodeId: string | null, event: React.DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      if (dropIndicatorRef.current?.targetId === nodeId) updateIndicator(null)
      clearHoverTimer()
    },
    [updateIndicator, dropIndicatorRef, clearHoverTimer]
  )

  const dropDrag = useCallback(
    (target: AgentNode, event: React.DragEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const drop = readDropSource(
        indexRef.current,
        target,
        event,
        draggingIdRef.current,
        dropIndicatorRef.current
      )
      endDrag()
      if (!drop) return
      if (drop.position === 'inside') expandNode(target.id)
      void handlersRef.current
        .onMove(drop.source, target, drop.position)
        .catch((err) => toast.error(formatErrorMessage(err)))
    },
    [indexRef, draggingIdRef, dropIndicatorRef, endDrag, expandNode, handlersRef, toast]
  )

  return useMemo(() => ({ hoverDrag, leaveDrag, dropDrag }), [hoverDrag, leaveDrag, dropDrag])
}

export const useOrgTreeDrag = (
  indexRef: RefObject<OrgTreeIndex>,
  handlersRef: RefObject<OrgTreeParentHandlers>,
  expandNode: (nodeId: string) => void
) => {
  const toast = useToast()
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const draggingIdRef = useRef<string | null>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { dropIndicator, dropIndicatorRef, updateIndicator } = useDropIndicator()

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }, [])
  useEffect(() => clearHoverTimer, [clearHoverTimer])

  const endDrag = useCallback(() => {
    clearHoverTimer()
    draggingIdRef.current = null
    setDraggingId(null)
    updateIndicator(null)
  }, [clearHoverTimer, updateIndicator])

  const beginDrag = useCallback(
    (node: AgentNode, event: React.DragEvent) => {
      draggingIdRef.current = node.id
      setDraggingId(node.id)
      updateIndicator(null)
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(DRAG_MIME, node.id)
      event.dataTransfer.setData('text/plain', node.id)
    },
    [updateIndicator]
  )

  const shared = {
    indexRef,
    draggingIdRef,
    dropIndicatorRef,
    handlersRef,
    updateIndicator,
    clearHoverTimer,
    endDrag,
    toast,
  }
  const { hoverDrag, leaveDrag, dropDrag } = useRowDrop({
    ...shared,
    hoverTimerRef,
    expandNode,
  })
  const { hoverRootZone, dropRootZone } = useRootZoneDrag(shared)

  const handlers = useMemo(
    () => ({
      beginDrag,
      hoverDrag,
      leaveDrag,
      dropDrag,
      endDrag,
      hoverRootZone,
      dropRootZone,
    }),
    [beginDrag, hoverDrag, leaveDrag, dropDrag, endDrag, hoverRootZone, dropRootZone]
  )

  return {
    draggingId,
    draggingIdRef,
    dropIndicator,
    handlers,
  }
}
