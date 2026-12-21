import type {
  AgentNode,
  CliInstallJob,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  RecoveryStatus,
  StudioEvent,
  Task,
} from '../../shared/types.ts'

import { isNodeLiveStatus, isSameNode, reconcileNodesEvent } from './store-nodes.ts'
import {
  bumpScopedRevision,
  type CollectionRevisions,
  createCollectionRevisions,
  createScopedRevisions,
} from './store-revisions.ts'

export { isNodeLiveStatus } from './store-nodes.ts'
export {
  isNodeDormant,
  isNodeWakeable,
  type NodePresence,
  type NodePresenceInput,
  resolveNodePresence,
} from './workspace-badges.ts'

export interface StoreCollections {
  revisions: CollectionRevisions
  taskRevisionsByProject: Map<string, number>
  nodeRevisionsByTask: Map<string, number>
  projects: Project[]
  tasks: Task[]
  nodes: AgentNode[]
  interactions: Record<string, NodeInteractionState>
}

export const createStoreCollections = (): StoreCollections => ({
  revisions: createCollectionRevisions(),
  ...createScopedRevisions(),
  projects: [],
  tasks: [],
  nodes: [],
  interactions: {},
})

export const createListenerSet = <Args extends unknown[]>() => {
  const listeners = new Set<(...args: Args) => void>()
  return {
    subscribe: (listener: (...args: Args) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    notify: (...args: Args) => {
      for (const listener of listeners) listener(...args)
    },
  }
}

export type DraftRestoredPayload = Extract<StudioEvent, { type: 'draft_restored' }>

export interface StoreEventHandlers {
  setProjects: (projects: Project[]) => void
  setTasks: (tasks: Task[]) => void
  setNodes: (nodes: AgentNode[]) => void
  setPresets: (presets: CommandPreset[]) => void
  setHandoffs: (
    updater: (prev: Record<string, NodeHandoffState>) => Record<string, NodeHandoffState>
  ) => void
  setInteractions: (interactions: Record<string, NodeInteractionState>) => void
  setRecoveryStatus: (status: RecoveryStatus) => void
  bumpRecoveryRevision: () => void
  notifyHandoff: (handoff: NodeHandoffState) => void
  notifyInteractionEscalated: (interaction: NodeInteractionState) => void
  notifyTerminal: (nodeId: string, data: string, endOffset: number, bootId?: string) => void
  notifyNodeLifecycle?: (nodeId: string, live: boolean | null) => void
  notifyDraftRestored?: (payload: DraftRestoredPayload) => void
  notifyInputRejected?: (nodeId: string, message: string) => void
  notifyCliInstall?: (job: CliInstallJob) => void
  refreshReports: (taskId: string) => void
  pruneReportsForTasks: (removedTaskIds: Set<string>) => void
  syncPrunedMemory: (projects: Project[], tasks: Task[], nodes: AgentNode[]) => void
}

const pruneInteractions = (
  collections: StoreCollections,
  shouldRemove: (interaction: NodeInteractionState) => boolean,
  setInteractions: StoreEventHandlers['setInteractions']
) => {
  const prev = collections.interactions
  let changed = false
  const next: Record<string, NodeInteractionState> = {}
  for (const [nodeId, item] of Object.entries(prev)) {
    if (shouldRemove(item)) changed = true
    else next[nodeId] = item
  }
  if (changed) {
    collections.revisions.interactions += 1
    collections.interactions = next
    setInteractions(next)
  }
}

const findRemovedTaskIds = (tasks: Task[], keep: (task: Task) => boolean): Set<string> => {
  const removed = new Set<string>()
  for (const task of tasks) {
    if (!keep(task)) removed.add(task.id)
  }
  return removed
}

const applyProjectsEvent = (
  collections: StoreCollections,
  event: Extract<StudioEvent, { type: 'projects' }>,
  handlers: StoreEventHandlers
) => {
  collections.revisions.projects += 1
  collections.projects = event.projects
  handlers.setProjects(event.projects)
  const projectIds = new Set(event.projects.map((p) => p.id))
  const removedTaskIds = findRemovedTaskIds(collections.tasks, (t) => projectIds.has(t.project_id))
  if (removedTaskIds.size > 0) {
    for (const task of collections.tasks) {
      if (removedTaskIds.has(task.id))
        bumpScopedRevision(collections.taskRevisionsByProject, task.project_id)
    }
    const nextTasks = collections.tasks.filter((t) => projectIds.has(t.project_id))
    collections.tasks = nextTasks
    handlers.setTasks(nextTasks)
    pruneInteractions(
      collections,
      (item) => removedTaskIds.has(item.task_id),
      handlers.setInteractions
    )
    handlers.pruneReportsForTasks(removedTaskIds)
  }
  handlers.syncPrunedMemory(event.projects, collections.tasks, collections.nodes)
}

const applyTasksEvent = (
  collections: StoreCollections,
  event: Extract<StudioEvent, { type: 'tasks' }>,
  handlers: StoreEventHandlers
) => {
  collections.revisions.tasks += 1
  bumpScopedRevision(collections.taskRevisionsByProject, event.project_id)
  const remainingTaskIds = new Set(event.tasks.map((t) => t.id))
  const removedTaskIds = findRemovedTaskIds(
    collections.tasks,
    (t) => t.project_id !== event.project_id || remainingTaskIds.has(t.id)
  )
  const nextTasks = [
    ...collections.tasks.filter((t) => t.project_id !== event.project_id),
    ...event.tasks,
  ]
  collections.tasks = nextTasks
  handlers.setTasks(nextTasks)
  if (removedTaskIds.size > 0) {
    pruneInteractions(
      collections,
      (item) => removedTaskIds.has(item.task_id),
      handlers.setInteractions
    )
    handlers.pruneReportsForTasks(removedTaskIds)
  }
  handlers.syncPrunedMemory(collections.projects, nextTasks, collections.nodes)
}

export const isNodeRecovering = (
  recovery: Pick<RecoveryStatus, 'phase' | 'items'> | null | undefined,
  nodeId: string
): boolean =>
  recovery?.phase === 'running' &&
  recovery.items.some(
    (item) => item.node_id === nodeId && (item.state === 'pending' || item.state === 'starting')
  )

const applyNodesEvent = (
  collections: StoreCollections,
  event: Extract<StudioEvent, { type: 'nodes' }>,
  handlers: StoreEventHandlers
) => {
  collections.revisions.nodes += 1
  bumpScopedRevision(collections.nodeRevisionsByTask, event.task_id)
  const { nodes: nextNodes, membershipChanged } = reconcileNodesEvent(
    collections,
    event.task_id,
    event.nodes,
    handlers.notifyNodeLifecycle
  )
  if (nextNodes !== collections.nodes) {
    collections.nodes = nextNodes
    handlers.setNodes(nextNodes)
  }
  if (!membershipChanged) return
  const nodeIds = new Set(event.nodes.map((n) => n.id))
  pruneInteractions(
    collections,
    (item) => item.task_id === event.task_id && !nodeIds.has(item.node_id),
    handlers.setInteractions
  )
  handlers.syncPrunedMemory(collections.projects, collections.tasks, nextNodes)
}

const applyHandoffEvent = (
  collections: StoreCollections,
  event: Extract<StudioEvent, { type: 'handoff' | 'handoff_cleared' }>,
  handlers: StoreEventHandlers
) => {
  collections.revisions.handoffs += 1
  if (event.type === 'handoff') {
    handlers.setHandoffs((prev) => ({ ...prev, [event.handoff.node_id]: event.handoff }))
    handlers.notifyHandoff(event.handoff)
    return
  }
  handlers.setHandoffs((prev) => {
    if (!(event.node_id in prev)) return prev
    const next = { ...prev }
    delete next[event.node_id]
    return next
  })
}

const applyInteractionEvent = (
  collections: StoreCollections,
  event: Extract<StudioEvent, { type: 'interaction' | 'interaction_cleared' }>,
  handlers: StoreEventHandlers
) => {
  collections.revisions.interactions += 1
  if (event.type === 'interaction_cleared') {
    if (!(event.node_id in collections.interactions)) return
    const next = { ...collections.interactions }
    delete next[event.node_id]
    collections.interactions = next
    handlers.setInteractions(next)
    return
  }
  const previous = collections.interactions[event.interaction.node_id]
  const next = {
    ...collections.interactions,
    [event.interaction.node_id]: event.interaction,
  }
  collections.interactions = next
  handlers.setInteractions(next)
  if (event.interaction.escalated_to_user && !previous?.escalated_to_user) {
    handlers.notifyInteractionEscalated(event.interaction)
  }
}

export const dispatchStudioEvent = (
  collections: StoreCollections,
  event: StudioEvent,
  handlers: StoreEventHandlers
): void => {
  switch (event.type) {
    case 'projects':
      applyProjectsEvent(collections, event, handlers)
      break
    case 'tasks':
      applyTasksEvent(collections, event, handlers)
      break
    case 'nodes':
      applyNodesEvent(collections, event, handlers)
      break
    case 'presets':
      collections.revisions.presets += 1
      handlers.setPresets(event.presets)
      break
    case 'handoff':
    case 'handoff_cleared':
      applyHandoffEvent(collections, event, handlers)
      break
    case 'interaction':
    case 'interaction_cleared':
      applyInteractionEvent(collections, event, handlers)
      break
    case 'terminal': {
      const bootId = (event as { boot_id?: unknown }).boot_id
      if (typeof bootId === 'string' && bootId) {
        handlers.notifyTerminal(event.node_id, event.data, event.end_offset, bootId)
      } else {
        handlers.notifyTerminal(event.node_id, event.data, event.end_offset)
      }
      break
    }
    case 'recovery':
      handlers.bumpRecoveryRevision()
      handlers.setRecoveryStatus(event.status)
      break
    case 'reports':
      handlers.refreshReports(event.task_id)
      break
    case 'draft_restored':
      handlers.notifyDraftRestored?.(event)
      break
    case 'input_rejected':
      handlers.notifyInputRejected?.(event.node_id, event.message)
      break
    case 'cli_install':
      handlers.notifyCliInstall?.(event.job)
      break
  }
}

export const insertCreatedTask = (
  collections: StoreCollections,
  task: Task,
  root: AgentNode
): { tasks: Task[]; nodes: AgentNode[] } => {
  collections.revisions.tasks += 1
  collections.revisions.nodes += 1
  bumpScopedRevision(collections.taskRevisionsByProject, task.project_id)
  bumpScopedRevision(collections.nodeRevisionsByTask, task.id)
  const tasks = collections.tasks.some((t) => t.id === task.id)
    ? collections.tasks
    : [...collections.tasks, task]
  const nodes = collections.nodes.some((n) => n.id === root.id)
    ? collections.nodes
    : [...collections.nodes, root]
  collections.tasks = tasks
  collections.nodes = nodes
  return { tasks, nodes }
}

export const upsertNodeInCollections = (
  collections: StoreCollections,
  updated: AgentNode,
  notifyLifecycle?: StoreEventHandlers['notifyNodeLifecycle']
) => {
  collections.revisions.nodes += 1
  bumpScopedRevision(collections.nodeRevisionsByTask, updated.task_id)
  const idx = collections.nodes.findIndex((n) => n.id === updated.id)
  const prev = idx === -1 ? undefined : collections.nodes[idx]
  if (prev) {
    const live = isNodeLiveStatus(updated)
    if (live !== isNodeLiveStatus(prev)) notifyLifecycle?.(updated.id, live)
    if (isSameNode(prev, updated)) return collections.nodes
  }
  const nodes = idx === -1 ? [...collections.nodes, updated] : collections.nodes.with(idx, updated)
  collections.nodes = nodes
  return nodes
}
