import { compareAgentNodes } from '../../../shared/node-sort.ts'
import type { AgentNode } from '../../../shared/types.ts'

export const DRAG_MIME = 'application/x-agent-studio-node'

export type DropTarget = { kind: 'node'; id: string } | { kind: 'root' }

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
    list.sort(compareAgentNodes)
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

export const canDropOnNode = (
  index: OrgTreeIndex,
  sourceId: string | null,
  targetId: string
): boolean => {
  if (!sourceId || sourceId === targetId) return false
  const source = index.nodesById.get(sourceId)
  const target = index.nodesById.get(targetId)
  if (!source || !target || source.parent_id === target.id) return false
  return !isDescendant(index.nodesById, source.id, target.id)
}

export const canPromoteToRoot = (index: OrgTreeIndex, sourceId: string | null): boolean => {
  if (!sourceId) return false
  const source = index.nodesById.get(sourceId)
  return Boolean(source && source.parent_id !== null)
}
