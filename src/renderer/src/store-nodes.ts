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

// Preserve per-node object identity across task broadcasts so memoized rows, headers, and
// terminals skip the ~49 unchanged nodes whenever a single node's status or unread count flips.
export const reconcileNodesEvent = (
  collections: Pick<StoreCollections, 'nodes'>,
  taskId: string,
  incoming: AgentNode[],
  notifyLifecycle: StoreEventHandlers['notifyNodeLifecycle']
): { nodes: AgentNode[]; membershipChanged: boolean } => {
  const prevById = new Map<string, AgentNode>()
  const otherNodes: AgentNode[] = []
  let prevTaskCount = 0
  for (const node of collections.nodes) {
    if (node.task_id === taskId) {
      prevById.set(node.id, node)
      prevTaskCount += 1
    } else {
      otherNodes.push(node)
    }
  }

  let membershipChanged = prevById.size !== incoming.length
  const taskNodes = incoming.map((node) => {
    const prev = prevById.get(node.id)
    if (!prev) {
      membershipChanged = true
      if (isNodeLiveStatus(node)) notifyLifecycle?.(node.id, true)
      return node
    }
    prevById.delete(node.id)
    const live = isNodeLiveStatus(node)
    if (live !== isNodeLiveStatus(prev)) notifyLifecycle?.(node.id, live)
    return isSameNode(prev, node) ? prev : node
  })

  for (const removedId of prevById.keys()) {
    notifyLifecycle?.(removedId, null)
  }

  let unchanged = prevTaskCount === incoming.length && prevById.size === 0
  if (unchanged) {
    let taskIndex = 0
    for (const node of collections.nodes) {
      if (node.task_id !== taskId) continue
      if (taskNodes[taskIndex] !== node) {
        unchanged = false
        break
      }
      taskIndex += 1
    }
  }
  if (unchanged) return { nodes: collections.nodes, membershipChanged }
  return { nodes: [...otherNodes, ...taskNodes], membershipChanged }
}
