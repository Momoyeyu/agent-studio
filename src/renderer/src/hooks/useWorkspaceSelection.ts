import { useMemo } from 'react'
import type { AgentNode, Project, Task } from '../../../shared/types.ts'
import type { useStudioStore } from '../store.ts'

type StoreSnapshot = ReturnType<typeof useStudioStore>

const findHandoffTarget = (nodes: AgentNode[], nodeId: string | null) =>
  nodeId ? nodes.find((n) => n.id === nodeId) : undefined

export const useWorkspaceSelection = (store: StoreSnapshot, handoffDetailNodeId: string | null) => {
  const project: Project | null =
    store.projects.find((p) => p.id === store.selectedProjectId) ?? null
  const task: Task | null = store.tasks.find((t) => t.id === store.selectedTaskId) ?? null
  const node: AgentNode | null = store.nodes.find((n) => n.id === store.selectedNodeId) ?? null
  const rootNode = store.nodes.find((n) => n.id === task?.root_node_id) ?? null
  const preset = node ? store.presets.find((p) => p.id === node.preset_id) : undefined
  const handoff = node ? store.handoffs[node.id] : undefined
  const interaction = node ? store.interactionsByNode[node.id] : undefined
  const handoffDetail = handoffDetailNodeId ? store.handoffs[handoffDetailNodeId] : undefined
  const handoffDetailNodeName = findHandoffTarget(store.nodes, handoffDetailNodeId)?.name

  return useMemo(
    () => ({
      project,
      task,
      node,
      rootNode,
      preset,
      handoff,
      interaction,
      handoffDetail,
      handoffDetailNodeName,
    }),
    [
      project,
      task,
      node,
      rootNode,
      preset,
      handoff,
      interaction,
      handoffDetail,
      handoffDetailNodeName,
    ]
  )
}
