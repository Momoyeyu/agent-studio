import type { AgentNode } from '../../shared/types.ts'
import type { StoreCollections, StoreEventHandlers } from './store-events.ts'

// Physical PTY residency only: terminal attach, scrollback and process teardown depend on this.
export const isNodeLiveStatus = (node: Pick<AgentNode, 'status'> | undefined): boolean =>
  node?.status === 'starting' || node?.status === 'running' || node?.status === 'idle'

export const isSameNode = (a: AgentNode, b: AgentNode): boolean => {
  if (a === b) return true
  const keys = Object.keys(a) as (keyof AgentNode)[]
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

// Both a live task event and a reconnect snapshot describe a complete set of nodes
// in their scope. Terminal sessions need the same transitions in either case.
export const reconcileNodeList = (
  previous: AgentNode[],
  incoming: AgentNode[],
  notifyLifecycle: StoreEventHandlers['notifyNodeLifecycle']
): { nodes: AgentNode[]; membershipChanged: boolean } => {
  const byId = new Map(previous.map((node) => [node.id, node]))
  let membershipChanged = previous.length !== incoming.length
  const nodes = incoming.map((node) => {
    const prev = byId.get(node.id)
    if (!prev) {
      membershipChanged = true
      if (isNodeLiveStatus(node)) notifyLifecycle?.(node.id, true)
      return node
    }
    byId.delete(node.id)
    if (isSameNode(prev, node)) return prev
    const live = isNodeLiveStatus(node)
    if (live !== isNodeLiveStatus(prev)) notifyLifecycle?.(node.id, live)
    return node
  })
  for (const id of byId.keys()) notifyLifecycle?.(id, null)
  const unchanged = !membershipChanged && nodes.every((node, index) => node === previous[index])
  return { nodes: unchanged ? previous : nodes, membershipChanged }
}

export const reconcileNodesEvent = (
  collections: Pick<StoreCollections, 'nodes'>,
  taskId: string,
  incoming: AgentNode[],
  notifyLifecycle: StoreEventHandlers['notifyNodeLifecycle']
): { nodes: AgentNode[]; membershipChanged: boolean } => {
  const previous: AgentNode[] = []
  const otherNodes: AgentNode[] = []
  for (const node of collections.nodes) {
    if (node.task_id === taskId) previous.push(node)
    else otherNodes.push(node)
  }
  const { nodes, membershipChanged } = reconcileNodeList(previous, incoming, notifyLifecycle)
  return {
    nodes: nodes === previous ? collections.nodes : [...otherNodes, ...nodes],
    membershipChanged,
  }
}
