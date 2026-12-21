import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'

export interface OrgTreeFilterInput {
  query: string
  attentionOnly: boolean
}

export interface OrgTreeFilterResult {
  active: boolean
  matchCount: number
  matchedIds: ReadonlySet<string> | null
  visibleIds: ReadonlySet<string> | null
  autoExpandIds: ReadonlySet<string> | null
}

type NodeLink = Pick<AgentNode, 'id' | 'parent_id'>

export const sidebarAttentionStorageKey = (taskId: string) =>
  `agent-studio-sidebar-attention:${taskId}`

export const SIDEBAR_CLEAR_FILTER_EVENT = 'agent-studio:sidebar-clear-filter'

export const clearAgentSidebarFilter = (taskId?: string) => {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(SIDEBAR_CLEAR_FILTER_EVENT, { detail: { taskId } }))
}

export const orgCollapsedStorageKey = (taskId: string) => `agent-studio-org-collapsed:${taskId}`

// Hooks cache the last-viewed task's filter/collapse state in memory. A cross-task notification
// reveal updates localStorage for the target task before React switches to it, so drop a matching
// cached entry to prevent the stale state from reviving (and overwriting localStorage) on switch.
export const invalidateTaskEntry = <E extends { taskId: string | null | undefined }>(
  entry: E,
  currentTaskId: E['taskId'],
  targetTaskId: string | undefined,
  createCurrent: () => E
): E => {
  if (!targetTaskId || targetTaskId === currentTaskId || entry.taskId !== targetTaskId) return entry
  return createCurrent()
}

export const pruneTaskSidebarStorage = (
  taskIds: ReadonlySet<string>,
  storage?: Pick<Storage, 'removeItem'>
) => {
  if (taskIds.size === 0) return
  let target = storage
  if (!target) {
    try {
      target = window.localStorage
    } catch {
      return
    }
  }
  try {
    for (const taskId of taskIds) {
      target.removeItem(sidebarAttentionStorageKey(taskId))
      target.removeItem(orgCollapsedStorageKey(taskId))
    }
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export const parseCollapsedIds = (
  raw: string | null,
  validIds?: ReadonlySet<string>
): Set<string> => {
  if (!raw) return new Set()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(
      parsed.filter(
        (id): id is string =>
          typeof id === 'string' && id.length > 0 && (!validIds || validIds.has(id))
      )
    )
  } catch {
    return new Set()
  }
}

export const isAttentionNode = (
  node: Pick<AgentNode, 'unread_count'>,
  interaction?: Pick<NodeInteractionState, 'escalated_to_user'>
): boolean => interaction?.escalated_to_user === true || node.unread_count > 0

export const matchesOrgTreeQuery = (
  node: Pick<AgentNode, 'name' | 'role' | 'preset_id'>,
  preset: Pick<CommandPreset, 'display_name'> | undefined,
  query: string
): boolean => {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const haystack = [node.name, node.role, preset?.display_name ?? '', node.preset_id ?? '']
    .join('\n')
    .toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

export const collectAncestorIds = (
  nodesById: ReadonlyMap<string, NodeLink>,
  nodeId: string
): string[] => {
  const ancestors: string[] = []
  const seen = new Set<string>([nodeId])
  let cursor = nodesById.get(nodeId)
  while (cursor?.parent_id && !seen.has(cursor.parent_id)) {
    const parentId = cursor.parent_id
    const parent = nodesById.get(parentId)
    if (!parent) break
    seen.add(parentId)
    ancestors.push(parentId)
    cursor = parent
  }
  return ancestors
}

export const computeOrgTreeFilter = (
  nodes: readonly AgentNode[],
  presets: readonly CommandPreset[],
  interactionsByNode: Readonly<Record<string, NodeInteractionState>>,
  { query, attentionOnly }: OrgTreeFilterInput
): OrgTreeFilterResult => {
  const trimmed = query.trim()
  const active = trimmed.length > 0 || attentionOnly
  if (!active) {
    return {
      active: false,
      matchCount: nodes.length,
      matchedIds: null,
      visibleIds: null,
      autoExpandIds: null,
    }
  }

  const nodesById = new Map(nodes.map((node) => [node.id, node]))
  const presetsById = new Map(presets.map((preset) => [preset.id, preset]))
  const visibleIds = new Set<string>()
  const autoExpandIds = new Set<string>()
  const matchedIds = new Set<string>()

  for (const node of nodes) {
    if (attentionOnly && !isAttentionNode(node, interactionsByNode[node.id])) continue
    const preset = node.preset_id ? presetsById.get(node.preset_id) : undefined
    if (!matchesOrgTreeQuery(node, preset, trimmed)) continue
    matchedIds.add(node.id)
    visibleIds.add(node.id)
    for (const ancestorId of collectAncestorIds(nodesById, node.id)) {
      visibleIds.add(ancestorId)
      autoExpandIds.add(ancestorId)
    }
  }

  return {
    active,
    matchCount: matchedIds.size,
    matchedIds: trimmed ? matchedIds : null,
    visibleIds,
    autoExpandIds,
  }
}

export const getCollapsibleParentIds = (nodes: readonly NodeLink[]): string[] => {
  const parentIds = new Set<string>()
  const nodeIds = new Set(nodes.map((node) => node.id))
  for (const node of nodes) {
    if (node.parent_id && nodeIds.has(node.parent_id)) parentIds.add(node.parent_id)
  }
  return [...parentIds]
}

export const areAllParentsCollapsed = (
  parentIds: readonly string[],
  collapsed: ReadonlySet<string>
): boolean => parentIds.length > 0 && parentIds.every((id) => collapsed.has(id))
