import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  RecoveryStatus,
  StudioEvent,
  Task,
} from '../../shared/types.ts'

export {
  isNodeDormant,
  isNodeWakeable,
  type NodePresence,
  type NodePresenceInput,
  resolveNodePresence,
} from './workspace-badges.ts'

// Per-collection revisions guard snapshot hydration against newer live events;
// high-frequency `terminal` events intentionally never touch these counters (AGENTS.md invariant 6).
export interface CollectionRevisions {
  projects: number
  tasks: number
  nodes: number
  presets: number
  handoffs: number
  interactions: number
}

export interface StoreCollections {
  revisions: CollectionRevisions
  projects: Project[]
  tasks: Task[]
  nodes: AgentNode[]
  interactions: Record<string, NodeInteractionState>
}

export const createStoreCollections = (): StoreCollections => ({
  revisions: { projects: 0, tasks: 0, nodes: 0, presets: 0, handoffs: 0, interactions: 0 },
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

// Physical PTY residency only: terminal attach, scrollback and process teardown depend on this.
export const isNodeLiveStatus = (node: Pick<AgentNode, 'status'> | undefined): boolean =>
  node?.status === 'starting' || node?.status === 'running' || node?.status === 'idle'

export const isNodeRecovering = (
  recovery: Pick<RecoveryStatus, 'phase' | 'items'> | null | undefined,
  nodeId: string
): boolean =>
  recovery?.phase === 'running' &&
  recovery.items.some(
    (item) => item.node_id === nodeId && (item.state === 'pending' || item.state === 'starting')
  )

const isSameNode = (a: AgentNode, b: AgentNode): boolean => {
  if (a === b) return true
  const keys = Object.keys(a) as (keyof AgentNode)[]
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => a[key] === b[key])
}

// Preserve per-node object identity across task broadcasts so memoized rows, headers, and
// terminals skip the ~49 unchanged nodes whenever a single node's status or unread count flips.
const reconcileNodesEvent = (
  collections: StoreCollections,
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

const applyNodesEvent = (
  collections: StoreCollections,
  event: Extract<StudioEvent, { type: 'nodes' }>,
  handlers: StoreEventHandlers
) => {
  collections.revisions.nodes += 1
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
  }
}

export const insertCreatedTask = (
  collections: StoreCollections,
  task: Task,
  root: AgentNode
): { tasks: Task[]; nodes: AgentNode[] } => {
  collections.revisions.tasks += 1
  collections.revisions.nodes += 1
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
