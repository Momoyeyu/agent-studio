import type { AgentNode, NodeMovePosition } from '../../../shared/types.ts'

export const DRAG_MIME = 'application/x-agent-studio-node'

export interface DropIndicator {
  targetId: string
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

export const canDropNode = (
  index: OrgTreeIndex,
  sourceId: string | null,
  targetId: string,
  position: NodeMovePosition
): boolean => {
  if (!sourceId || sourceId === targetId) return false
  const { nodesById, childrenByParent } = index
  const source = nodesById.get(sourceId)
  const target = nodesById.get(targetId)
  if (!source || !target) return false

  if (position === 'inside') {
    if (source.parent_id === target.id) return false
    if (source.parent_id === null) return true
    return !isDescendant(nodesById, source.id, target.id)
  }

  // Sibling reorder / cross-parent slot insert (`before` / `after`)
  if (source.parent_id === null || target.parent_id === null) return false
  if (
    source.parent_id !== target.parent_id &&
    isDescendant(nodesById, source.id, target.parent_id)
  ) {
    return false
  }
  if (source.parent_id === target.parent_id) {
    const siblings = childrenByParent.get(target.parent_id) ?? []
    const srcIdx = siblings.findIndex((n) => n.id === source.id)
    const dstIdx = siblings.findIndex((n) => n.id === target.id)
    if (srcIdx === -1 || dstIdx === -1) return false
    if (position === 'before' && srcIdx === dstIdx - 1) return false
    if (position === 'after' && srcIdx === dstIdx + 1) return false
  }
  return true
}

export const resolveDropPosition = (
  index: OrgTreeIndex,
  sourceId: string | null,
  target: AgentNode,
  clientY: number,
  rect: Pick<DOMRect, 'top' | 'height'>
): NodeMovePosition | null => {
  if (!sourceId || sourceId === target.id) return null
  const source = index.nodesById.get(sourceId)
  if (!source) return null

  // Dragging root Boss or hovering root Boss always means reparent/promote (`inside`).
  if (source.parent_id === null || target.parent_id === null) {
    return canDropNode(index, sourceId, target.id, 'inside') ? 'inside' : null
  }

  const ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5
  let preferred: NodeMovePosition = 'inside'
  if (ratio < 0.28) preferred = 'before'
  else if (ratio > 0.72) preferred = 'after'

  if (canDropNode(index, sourceId, target.id, preferred)) return preferred
  // If hovering the shared boundary of adjacent siblings (no-op reorder), fall back to `inside` if valid.
  if (preferred !== 'inside' && canDropNode(index, sourceId, target.id, 'inside')) return 'inside'
  return null
}
