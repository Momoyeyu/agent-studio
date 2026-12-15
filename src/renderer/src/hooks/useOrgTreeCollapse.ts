import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentNode, NodeInteractionState } from '../../../shared/types.ts'
import {
  areAllParentsCollapsed,
  collectAncestorIds,
  getCollapsibleParentIds,
  invalidateTaskEntry,
  orgCollapsedStorageKey,
  parseCollapsedIds,
} from '../components/org-tree-filter.ts'
import { REVEAL_NODE_EVENT, type RevealNodeDetail } from '../notification-navigation.ts'

const readCollapsed = (taskId: string | null | undefined): Set<string> => {
  if (!taskId) return new Set()
  try {
    return parseCollapsedIds(window.localStorage.getItem(orgCollapsedStorageKey(taskId)))
  } catch {
    return new Set()
  }
}

const useOrgTreeAutoReveal = (
  taskId: string | null | undefined,
  nodes: readonly AgentNode[],
  interactionsByNode: Readonly<Record<string, NodeInteractionState>>,
  updateCollapsed: (updater: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void
) => {
  const seenRef = useRef({
    taskId,
    initialized: false,
    ids: new Set<string>(),
    escalated: new Set<string>(),
  })

  useEffect(() => {
    const state = seenRef.current
    if (state.taskId !== taskId) {
      state.taskId = taskId
      state.initialized = false
      state.ids = new Set()
      state.escalated = new Set()
    }
    if (nodes.length === 0) return
    if (!state.initialized) {
      state.initialized = true
      for (const node of nodes) {
        state.ids.add(node.id)
        if (interactionsByNode[node.id]?.escalated_to_user) state.escalated.add(node.id)
      }
      const validIds = new Set(nodes.map((node) => node.id))
      updateCollapsed((prev) => {
        const next = new Set([...prev].filter((id) => validIds.has(id)))
        return next.size === prev.size ? prev : next
      })
      return
    }
    const nodesById = new Map(nodes.map((node) => [node.id, node]))
    const toExpand = new Set<string>()
    for (const node of nodes) {
      const isNew = !state.ids.has(node.id)
      const isEscalated = interactionsByNode[node.id]?.escalated_to_user === true
      const newlyEscalated = isEscalated && !state.escalated.has(node.id)
      state.ids.add(node.id)
      if (isEscalated) state.escalated.add(node.id)
      if (isNew || newlyEscalated) {
        for (const ancestorId of collectAncestorIds(nodesById, node.id)) toExpand.add(ancestorId)
      }
    }
    if (toExpand.size === 0) return
    updateCollapsed((prev) => {
      let changed = false
      const next = new Set(prev)
      for (const id of toExpand) {
        if (next.delete(id)) changed = true
      }
      return changed ? next : prev
    })
  }, [taskId, nodes, interactionsByNode, updateCollapsed])
}

export const useOrgTreeCollapse = (
  taskId: string | null | undefined,
  nodes: readonly AgentNode[],
  interactionsByNode: Readonly<Record<string, NodeInteractionState>>
) => {
  const [entry, setEntry] = useState(() => ({ taskId, collapsed: readCollapsed(taskId) }))
  const collapsed = entry.taskId === taskId ? entry.collapsed : readCollapsed(taskId)

  const updateCollapsed = useCallback(
    (updater: (prev: ReadonlySet<string>) => ReadonlySet<string>) => {
      setEntry((prev) => {
        const base = prev.taskId === taskId ? prev.collapsed : readCollapsed(taskId)
        const next = updater(base)
        return next === base ? prev : { taskId, collapsed: new Set(next) }
      })
    },
    [taskId]
  )

  useEffect(() => {
    if (!taskId) return
    try {
      window.localStorage.setItem(orgCollapsedStorageKey(taskId), JSON.stringify([...collapsed]))
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, [taskId, collapsed])

  useEffect(() => {
    const onReveal = (event: Event) => {
      const detail = (event as CustomEvent<RevealNodeDetail>).detail
      if (!detail || detail.ancestorIds.length === 0) return
      if (detail.taskId !== taskId) {
        setEntry((prev) =>
          invalidateTaskEntry(prev, taskId, detail.taskId, () => ({
            taskId,
            collapsed: readCollapsed(taskId),
          }))
        )
        return
      }
      const ancestors = new Set(detail.ancestorIds)
      updateCollapsed((prev) => {
        const next = new Set([...prev].filter((id) => !ancestors.has(id)))
        return next.size === prev.size ? prev : next
      })
    }
    window.addEventListener(REVEAL_NODE_EVENT, onReveal)
    return () => window.removeEventListener(REVEAL_NODE_EVENT, onReveal)
  }, [taskId, updateCollapsed])

  useOrgTreeAutoReveal(taskId, nodes, interactionsByNode, updateCollapsed)
  const parentIds = useMemo(() => getCollapsibleParentIds(nodes), [nodes])

  const expandNode = useCallback(
    (id: string) => {
      updateCollapsed((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    },
    [updateCollapsed]
  )

  const toggleCollapse = useCallback(
    (id: string) => {
      updateCollapsed((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [updateCollapsed]
  )

  const allCollapsed = areAllParentsCollapsed(parentIds, collapsed)
  const toggleAllCollapse = useCallback(() => {
    if (parentIds.length === 0) return
    if (allCollapsed) updateCollapsed(() => new Set())
    else updateCollapsed((prev) => new Set([...prev, ...parentIds]))
  }, [allCollapsed, parentIds, updateCollapsed])

  return {
    collapsed,
    expandNode,
    toggleCollapse,
    allCollapsed,
    hasParents: parentIds.length > 0,
    toggleAllCollapse,
  }
}
