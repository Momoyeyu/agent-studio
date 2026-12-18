import type { AgentNode } from '../../shared/types.ts'

export type RestartableNode = Pick<AgentNode, 'id' | 'task_id' | 'status'>

export interface RestartRequestDeps {
  restartNode: (taskId: string, target: string) => Promise<unknown>
  onBusyNodeChange: (nodeId: string | null) => void
  onError: (err: unknown) => void
}

export const isRestartBusy = (
  node: Pick<AgentNode, 'id' | 'status'>,
  busyNodeId: string | null
): boolean => node.status === 'starting' || busyNodeId === node.id

/** One-click restart with no confirmation dialog; dormant nodes are started by the kernel with their session resumed. */
export const requestNodeRestart = (
  node: RestartableNode,
  busyNodeId: string | null,
  deps: RestartRequestDeps
): boolean => {
  if (isRestartBusy(node, busyNodeId)) return false
  deps.onBusyNodeChange(node.id)
  void deps
    .restartNode(node.task_id, node.id)
    .catch(deps.onError)
    .finally(() => deps.onBusyNodeChange(null))
  return true
}
