import type { AgentNode, NodeMovePosition } from '../../../shared/types.ts'

export const DRAG_MIME = 'application/x-agent-studio-node'

export interface DropIndicator {
  targetId: string | null
  position: NodeMovePosition
}

export interface OrgTreeIndex {
  nodesById: Map<string, AgentNode>
  childrenByParent: Map<string | null, AgentNode[]>
  roots: AgentNode[]
}

const isSameNodeList = (a: AgentNode[] | undefined, b: AgentNode[]): a is AgentNode[] =>
  Boolean(a && a.length === b.length && a.every((node, index) => node === b[index]))

// Reuse unchanged child lists so memoized OrgTreeNode rows skip rendering when a sibling's status flips.
export const buildOrgTreeIndex = (
  nodes: AgentNode[],
  rootNodeId: string | undefined,
  previous: OrgTreeIndex | null
): OrgTreeIndex => {
  const nodesById = new Map<string, AgentNode>()
  const childrenByParent = new Map<string | null, AgentNode[]>()
  for (const node of nodes) {
    nodesById.set(node.id, node)
    const list = childrenByParent.get(node.parent_id) ?? []
    list.push(node)
    childrenByParent.set(node.parent_id, list)
  }
  for (const [parentId, list] of childrenByParent) {
    list.sort((a, b) => a.sort_order - b.sort_order || a.created_at - b.created_at)
    const prevList = previous?.childrenByParent.get(parentId)
    if (isSameNodeList(prevList, list)) childrenByParent.set(parentId, prevList)
  }
  const topLevel = childrenByParent.get(null) ?? []
  let roots = topLevel
  if (topLevel.length === 0 && rootNodeId) {
    roots = nodes.filter((node) => node.id === rootNodeId)
  }
  return { nodesById, childrenByParent, roots }
}

export const isDescendant = (
  nodesById: Map<string, AgentNode>,
  ancestorId: string,
  candidateId: string
): boolean => {
  const seen = new Set<string>()
  let cursor = nodesById.get(candidateId)
  while (cursor && !seen.has(cursor.id)) {
    if (cursor.id === ancestorId) return true
    seen.add(cursor.id)
    cursor = cursor.parent_id ? nodesById.get(cursor.parent_id) : undefined
  }
  return false
}

const isNoopSiblingMove = (
  childrenByParent: Map<string | null, AgentNode[]>,
  source: AgentNode,
  target: AgentNode,
  position: 'before' | 'after'
): boolean => {
  if (source.parent_id !== target.parent_id) return false
  const siblings = childrenByParent.get(target.parent_id) ?? []
  const srcIdx = siblings.findIndex((n) => n.id === source.id)
  const dstIdx = siblings.findIndex((n) => n.id === target.id)
  if (srcIdx === -1 || dstIdx === -1) return true
  return (
    (position === 'before' && srcIdx === dstIdx - 1) ||
    (position === 'after' && srcIdx === dstIdx + 1)
  )
}

const canDropOnRootZone = (roots: AgentNode[], source: AgentNode, position: NodeMovePosition) => {
  if (source.parent_id !== null) return true
  const srcIdx = roots.findIndex((n) => n.id === source.id)
  if (srcIdx === -1) return false
  if (position === 'before') return srcIdx > 0
  return srcIdx < roots.length - 1
}

export const canDropNode = (
  index: OrgTreeIndex,
  sourceId: string | null,
  targetId: string | null,
  position: NodeMovePosition
): boolean => {
  if (!sourceId || sourceId === targetId) return false
  const { nodesById, childrenByParent, roots } = index
  const source = nodesById.get(sourceId)
  if (!source) return false
  if (targetId === null) {
    return position === 'inside' ? false : canDropOnRootZone(roots, source, position)
  }
  const target = nodesById.get(targetId)
  if (!target) return false

  if (position === 'inside') {
    if (source.parent_id === target.id) return false
    return !isDescendant(nodesById, source.id, target.id)
  }

  if (
    source.parent_id !== target.parent_id &&
    target.parent_id !== null &&
    isDescendant(nodesById, source.id, target.parent_id)
  ) {
    return false
  }
  return !isNoopSiblingMove(childrenByParent, source, target, position)
}

export const resolveDropPosition = (
  index: OrgTreeIndex,
  sourceId: string | null,
  target: AgentNode,
  clientY: number,
  rect: Pick<DOMRect, 'top' | 'height'>
): NodeMovePosition | null => {
  if (!sourceId || sourceId === target.id) return null
  if (!index.nodesById.has(sourceId)) return null

  const ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5
  let preferred: NodeMovePosition = 'inside'
  if (ratio < 0.28) preferred = 'before'
  else if (ratio > 0.72) preferred = 'after'

  if (canDropNode(index, sourceId, target.id, preferred)) return preferred
  if (preferred !== 'inside' && canDropNode(index, sourceId, target.id, 'inside')) return 'inside'
  return null
}

export const resolveRootZonePosition = (
  index: OrgTreeIndex,
  sourceId: string | null,
  edge: 'before' | 'after'
): 'before' | 'after' | null => (canDropNode(index, sourceId, null, edge) ? edge : null)
