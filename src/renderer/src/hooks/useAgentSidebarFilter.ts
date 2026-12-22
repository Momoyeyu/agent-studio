import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import {
  computeOrgTreeFilter,
  SIDEBAR_CLEAR_FILTER_EVENT,
  sidebarAttentionStorageKey,
} from '../components/org-tree-filter.ts'

const readAttentionOnly = (taskId: string) => {
  try {
    return window.localStorage.getItem(sidebarAttentionStorageKey(taskId)) === '1'
  } catch {
    return false
  }
}

// Each mounted tree belongs to a keyed task. Searching the whole sidebar temporarily
// reveals matches even if that task normally only shows nodes needing attention.
export const useAgentSidebarFilter = (
  taskId: string,
  nodes: AgentNode[],
  presets: CommandPreset[],
  interactionsByNode: Record<string, NodeInteractionState>,
  query: string
) => {
  const [attention, setAttention] = useState(() => readAttentionOnly(taskId))
  const attentionOnly = !query && attention
  const updateAttention = useCallback(
    (value: boolean) => {
      setAttention(value)
      try {
        window.localStorage.setItem(sidebarAttentionStorageKey(taskId), value ? '1' : '0')
      } catch {
        // The in-memory filter is still usable.
      }
    },
    [taskId]
  )

  const filter = useMemo(
    () => computeOrgTreeFilter(nodes, presets, interactionsByNode, { query, attentionOnly }),
    [nodes, presets, interactionsByNode, query, attentionOnly]
  )
  useEffect(() => {
    const onClearRequest = (event: Event) => {
      const target = (event as CustomEvent<{ taskId?: string }>).detail?.taskId
      if (!target || target === taskId) updateAttention(false)
    }
    window.addEventListener(SIDEBAR_CLEAR_FILTER_EVENT, onClearRequest)
    return () => window.removeEventListener(SIDEBAR_CLEAR_FILTER_EVENT, onClearRequest)
  }, [taskId, updateAttention])

  return {
    attentionOnly,
    toggleAttention: () => updateAttention(!attention),
    filter,
    clearFilter: () => updateAttention(false),
  }
}
