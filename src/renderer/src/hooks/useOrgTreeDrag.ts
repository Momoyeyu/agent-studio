import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import type { OrgTreeParentHandlers } from '../components/OrgTreeNode.tsx'
import {
  canDropOnNode,
  canPromoteToRoot,
  DRAG_MIME,
  type DropTarget,
  type OrgTreeIndex,
} from '../components/org-tree-dnd.ts'

const readDraggedId = (draggingId: string | null, event: React.DragEvent): string =>
  draggingId || event.dataTransfer.getData(DRAG_MIME) || event.dataTransfer.getData('text/plain')

const isSameTarget = (a: DropTarget | null, b: DropTarget | null): boolean =>
  a === b || (a?.kind === 'node' && b?.kind === 'node' && a.id === b.id)

interface DragContext {
  indexRef: RefObject<OrgTreeIndex>
  draggingIdRef: RefObject<string | null>
  dropTargetRef: RefObject<DropTarget | null>
  hoverTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  updateDropTarget: (next: DropTarget | null) => boolean
  clearHoverTimer: () => void
  endDrag: () => void
  submitMove: (event: React.DragEvent, target: AgentNode | null) => void
  expandNode: (nodeId: string) => void
}

const useRowDropHandlers = (ctx: DragContext) => {
  const { indexRef, draggingIdRef, dropTargetRef, hoverTimerRef } = ctx
  const { updateDropTarget, clearHoverTimer, endDrag, submitMove, expandNode } = ctx

  const hoverDrag = useCallback(
    (target: AgentNode, hasChildren: boolean, expanded: boolean, event: React.DragEvent) => {
      const sourceId = readDraggedId(draggingIdRef.current, event)
      if (!canDropOnNode(indexRef.current, sourceId, target.id)) {
        if (dropTargetRef.current?.kind === 'node' && dropTargetRef.current.id === target.id) {
          updateDropTarget(null)
          clearHoverTimer()
        }
        return
      }
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      if (!updateDropTarget({ kind: 'node', id: target.id })) return
      clearHoverTimer()
      if (hasChildren && !expanded) {
        hoverTimerRef.current = setTimeout(() => expandNode(target.id), 500)
      }
    },
    [
      indexRef,
      draggingIdRef,
      dropTargetRef,
      hoverTimerRef,
      updateDropTarget,
      clearHoverTimer,
      expandNode,
    ]
  )

  const leaveDrag = useCallback(
    (nodeId: string | null, event: React.DragEvent) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      const current = dropTargetRef.current
      const isLeavingActive =
        nodeId === null
          ? current?.kind === 'root'
          : current?.kind === 'node' && current.id === nodeId
      if (isLeavingActive) updateDropTarget(null)
      clearHoverTimer()
    },
    [dropTargetRef, updateDropTarget, clearHoverTimer]
  )

  const dropDrag = useCallback(
    (target: AgentNode, event: React.DragEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const sourceId = readDraggedId(draggingIdRef.current, event)
      if (!canDropOnNode(indexRef.current, sourceId, target.id)) {
        endDrag()
        return
      }
      expandNode(target.id)
      submitMove(event, target)
    },
    [indexRef, draggingIdRef, endDrag, expandNode, submitMove]
  )

  return useMemo(() => ({ hoverDrag, leaveDrag, dropDrag }), [hoverDrag, leaveDrag, dropDrag])
}

const useRootDropHandlers = (ctx: DragContext) => {
  const { indexRef, draggingIdRef, dropTargetRef, updateDropTarget, clearHoverTimer } = ctx
  const { endDrag, submitMove } = ctx

  const hoverRootZone = useCallback(
    (event: React.DragEvent) => {
      const sourceId = readDraggedId(draggingIdRef.current, event)
      if (!canPromoteToRoot(indexRef.current, sourceId)) {
        if (dropTargetRef.current?.kind === 'root') updateDropTarget(null)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'move'
      if (updateDropTarget({ kind: 'root' })) clearHoverTimer()
    },
    [indexRef, draggingIdRef, dropTargetRef, updateDropTarget, clearHoverTimer]
  )

  const dropRootZone = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (!canPromoteToRoot(indexRef.current, readDraggedId(draggingIdRef.current, event))) {
        endDrag()
        return
      }
      submitMove(event, null)
    },
    [indexRef, draggingIdRef, endDrag, submitMove]
  )

  return useMemo(() => ({ hoverRootZone, dropRootZone }), [hoverRootZone, dropRootZone])
}

export const useOrgTreeDrag = (
  indexRef: RefObject<OrgTreeIndex>,
  handlersRef: RefObject<OrgTreeParentHandlers>,
  expandNode: (nodeId: string) => void
) => {
  const toast = useToast()
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const draggingIdRef = useRef<string | null>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const dropTargetRef = useRef<DropTarget | null>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const updateDropTarget = useCallback((next: DropTarget | null): boolean => {
    if (isSameTarget(dropTargetRef.current, next)) return false
    dropTargetRef.current = next
    setDropTarget(next)
    return true
  }, [])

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
    updateDropTarget(null)
  }, [clearHoverTimer, updateDropTarget])

  const submitMove = useCallback(
    (event: React.DragEvent, target: AgentNode | null) => {
      const sourceId = readDraggedId(draggingIdRef.current, event)
      const source = sourceId ? indexRef.current.nodesById.get(sourceId) : undefined
      endDrag()
      if (!source) return
      void handlersRef.current
        .onMove(source, target)
        .catch((err) => toast.error(formatErrorMessage(err)))
    },
    [indexRef, handlersRef, endDrag, toast]
  )

  const beginDrag = useCallback(
    (node: AgentNode, event: React.DragEvent) => {
      draggingIdRef.current = node.id
      setDraggingId(node.id)
      updateDropTarget(null)
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(DRAG_MIME, node.id)
      event.dataTransfer.setData('text/plain', node.id)
    },
    [updateDropTarget]
  )

  const ctx = {
    indexRef,
    draggingIdRef,
    dropTargetRef,
    hoverTimerRef,
    updateDropTarget,
    clearHoverTimer,
    endDrag,
    submitMove,
    expandNode,
  }
  const { hoverDrag, leaveDrag, dropDrag } = useRowDropHandlers(ctx)
  const { hoverRootZone, dropRootZone } = useRootDropHandlers(ctx)

  const handlers = useMemo(
    () => ({ beginDrag, hoverDrag, leaveDrag, dropDrag, endDrag, hoverRootZone, dropRootZone }),
    [beginDrag, hoverDrag, leaveDrag, dropDrag, endDrag, hoverRootZone, dropRootZone]
  )

  return { draggingId, draggingIdRef, dropTarget, handlers }
}
