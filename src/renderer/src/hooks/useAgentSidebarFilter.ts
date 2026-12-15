import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import {
  computeOrgTreeFilter,
  invalidateTaskEntry,
  SIDEBAR_CLEAR_FILTER_EVENT,
  sidebarAttentionStorageKey,
} from '../components/org-tree-filter.ts'

const readAttentionOnly = (taskId: string | undefined): boolean => {
  if (!taskId) return false
  try {
    return window.localStorage.getItem(sidebarAttentionStorageKey(taskId)) === '1'
  } catch {
    return false
  }
}

export const useAgentSidebarFilter = (
  taskId: string | undefined,
  nodes: AgentNode[],
  presets: CommandPreset[],
  interactionsByNode: Record<string, NodeInteractionState>
) => {
  const [queryEntry, setQueryEntry] = useState({ taskId, query: '' })
  const query = queryEntry.taskId === taskId ? queryEntry.query : ''
  const setQuery = useCallback((next: string) => setQueryEntry({ taskId, query: next }), [taskId])

  const [attentionEntry, setAttentionEntry] = useState(() => ({
    taskId,
    value: readAttentionOnly(taskId),
  }))
  const attentionOnly =
    attentionEntry.taskId === taskId ? attentionEntry.value : readAttentionOnly(taskId)
  const toggleAttention = useCallback(() => {
    const next = !attentionOnly
    setAttentionEntry({ taskId, value: next })
    if (taskId) {
      try {
        window.localStorage.setItem(sidebarAttentionStorageKey(taskId), next ? '1' : '0')
      } catch {
        // Storage may be unavailable in restricted contexts.
      }
    }
  }, [taskId, attentionOnly])

  const filter = useMemo(
    () => computeOrgTreeFilter(nodes, presets, interactionsByNode, { query, attentionOnly }),
    [nodes, presets, interactionsByNode, query, attentionOnly]
  )
  const clearFilter = useCallback(() => {
    setQuery('')
    if (attentionOnly) toggleAttention()
  }, [setQuery, attentionOnly, toggleAttention])

  useEffect(() => {
    const onClearRequest = (event: Event) => {
      const targetTaskId = (event as CustomEvent<{ taskId?: string }>).detail?.taskId
      if (!targetTaskId || targetTaskId === taskId) {
        clearFilter()
        return
      }
      setQueryEntry((prev) =>
        invalidateTaskEntry(prev, taskId, targetTaskId, () => ({ taskId, query: '' }))
      )
      setAttentionEntry((prev) =>
        invalidateTaskEntry(prev, taskId, targetTaskId, () => ({
          taskId,
          value: readAttentionOnly(taskId),
        }))
      )
    }
    window.addEventListener(SIDEBAR_CLEAR_FILTER_EVENT, onClearRequest)
    return () => window.removeEventListener(SIDEBAR_CLEAR_FILTER_EVENT, onClearRequest)
  }, [taskId, clearFilter])

  return { query, setQuery, attentionOnly, toggleAttention, filter, clearFilter }
}
