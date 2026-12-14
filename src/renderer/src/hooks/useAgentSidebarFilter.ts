import { useCallback, useMemo, useState } from 'react'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import { computeOrgTreeFilter, sidebarAttentionStorageKey } from '../components/org-tree-filter.ts'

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

  return { query, setQuery, attentionOnly, toggleAttention, filter, clearFilter }
}
