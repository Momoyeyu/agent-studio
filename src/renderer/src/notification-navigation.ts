import type { AgentNode } from '../../shared/types.ts'
import {
  clearAgentSidebarFilter,
  collectAncestorIds,
  orgCollapsedStorageKey,
  parseCollapsedIds,
  sidebarAttentionStorageKey,
} from './components/org-tree-filter.ts'

export const REVEAL_NODE_EVENT = 'agent-studio:reveal-node'

export interface RevealNodeDetail {
  taskId: string
  nodeId: string
  ancestorIds: string[]
}

export const expandStoredAncestors = (raw: string | null, ancestorIds: readonly string[]): string =>
  JSON.stringify([...parseCollapsedIds(raw)].filter((id) => !ancestorIds.includes(id)))

export const revealNodeInSidebar = (
  taskId: string,
  nodeId: string,
  nodes: readonly Pick<AgentNode, 'id' | 'parent_id'>[]
): void => {
  const ancestorIds = collectAncestorIds(new Map(nodes.map((node) => [node.id, node])), nodeId)
  clearAgentSidebarFilter(taskId)
  try {
    // Persist attention-filter reset too so cross-task jumps reveal the node before React re-renders.
    window.localStorage.removeItem(sidebarAttentionStorageKey(taskId))
    window.localStorage.setItem(
      orgCollapsedStorageKey(taskId),
      expandStoredAncestors(
        window.localStorage.getItem(orgCollapsedStorageKey(taskId)),
        ancestorIds
      )
    )
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  window.dispatchEvent(
    new CustomEvent<RevealNodeDetail>(REVEAL_NODE_EVENT, {
      detail: { taskId, nodeId, ancestorIds },
    })
  )
}
