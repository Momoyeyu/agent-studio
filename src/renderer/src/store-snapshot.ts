import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  StudioSnapshot,
  Task,
} from '../../shared/types.ts'
import type { StoreCollections, StoreEventHandlers } from './store-events.ts'
import { reconcileNodeList } from './store-nodes.ts'
import { isScopeTouched, type SnapshotStartRevisions } from './store-revisions.ts'

export interface SnapshotPatch {
  projects?: Project[]
  tasks?: Task[]
  nodes?: AgentNode[]
  presets?: CommandPreset[]
  handoffs?: Record<string, NodeHandoffState>
  interactions?: Record<string, NodeInteractionState>
}

const indexByNodeId = <T extends { node_id: string }>(
  items: readonly T[] | undefined
): Record<string, T> => {
  const byNode: Record<string, T> = {}
  for (const item of items ?? []) byNode[item.node_id] = item
  return byNode
}

const groupBy = <T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> => {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const list = groups.get(key)
    if (list) list.push(item)
    else groups.set(key, [item])
  }
  return groups
}

// Live tasks events replace one project's slice; merge snapshot slices for untouched projects so a
// concurrent event for project A never drops gap changes that landed for project B before the snapshot.
const reconcileTasksSlice = (
  collections: StoreCollections,
  snapshot: StudioSnapshot,
  start: SnapshotStartRevisions
): Task[] => {
  const liveByProject = groupBy(collections.tasks, (task) => task.project_id)
  const snapByProject = groupBy(snapshot.tasks, (task) => task.project_id)
  const emitted = new Set<string | null>()
  const next: Task[] = []
  const emitProject = (projectId: string | null) => {
    if (emitted.has(projectId)) return
    emitted.add(projectId)
    const slice = isScopeTouched(
      collections.taskRevisionsByProject,
      start.taskRevisionsByProject,
      projectId
    )
      ? liveByProject.get(projectId)
      : snapByProject.get(projectId)
    if (slice) next.push(...slice)
  }
  for (const task of collections.tasks) emitProject(task.project_id)
  for (const task of snapshot.tasks) emitProject(task.project_id)
  // A touched destination wins over the same task in a stale snapshot source.
  const liveTasksById = new Map(collections.tasks.map((task) => [task.id, task]))
  const merged = new Map(
    next.map((task) => {
      const live = liveTasksById.get(task.id)
      const current =
        live &&
        isScopeTouched(
          collections.taskRevisionsByProject,
          start.taskRevisionsByProject,
          live.project_id
        )
          ? live
          : task
      return [task.id, current] as const
    })
  )
  for (const taskId of collections.pendingTaskRemovals) {
    const previous = liveTasksById.get(taskId)
    const nextTask = merged.get(taskId)
    if (
      !previous ||
      nextTask?.project_id !== previous.project_id ||
      !isScopeTouched(
        collections.taskRevisionsByProject,
        start.taskRevisionsByProject,
        previous.project_id
      )
    ) {
      collections.pendingTaskRemovals.delete(taskId)
    }
  }
  return [...merged.values()]
}

// Build the authoritative list once. Running a whole-store update for every task
// made one racing event turn a reconnect into a quadratic scan.
const snapshotNodes = (
  collections: StoreCollections,
  snapshot: StudioSnapshot,
  start: SnapshotStartRevisions
): AgentNode[] => {
  if (collections.revisions.nodes === start.revisions.nodes) return snapshot.nodes
  const touched = new Set<string>()
  for (const [taskId, revision] of collections.nodeRevisionsByTask) {
    if (revision !== start.nodeRevisionsByTask.get(taskId)) touched.add(taskId)
  }
  const known = new Set(collections.tasks.map((task) => task.id))
  const merged = collections.nodes.filter((node) => touched.has(node.task_id))
  for (const node of snapshot.nodes) {
    if (!touched.has(node.task_id) && known.has(node.task_id)) merged.push(node)
  }
  return merged
}

export const reconcileStudioSnapshot = (
  collections: StoreCollections,
  snapshot: StudioSnapshot,
  start: SnapshotStartRevisions,
  notifyLifecycle?: StoreEventHandlers['notifyNodeLifecycle']
): SnapshotPatch => {
  const rev = collections.revisions
  const startRev = start.revisions
  const patch: SnapshotPatch = {}
  if (rev.projects === startRev.projects) {
    collections.projects = snapshot.projects
    patch.projects = snapshot.projects
  }
  if (rev.tasks === startRev.tasks) {
    collections.tasks = snapshot.tasks
    collections.pendingTaskRemovals.clear()
    patch.tasks = snapshot.tasks
  } else {
    collections.tasks = reconcileTasksSlice(collections, snapshot, start)
    patch.tasks = collections.tasks
  }
  const { nodes } = reconcileNodeList(
    collections.nodes,
    snapshotNodes(collections, snapshot, start),
    notifyLifecycle
  )
  collections.nodes = nodes
  patch.nodes = nodes
  const liveNodeIds = new Set(nodes.map((node) => node.id))
  if (rev.presets === startRev.presets) {
    patch.presets = snapshot.presets
  }
  if (rev.handoffs === startRev.handoffs && snapshot.handoffs) {
    patch.handoffs = indexByNodeId(
      snapshot.handoffs.filter((item) => liveNodeIds.has(item.node_id))
    )
  }
  if (rev.interactions === startRev.interactions) {
    collections.interactions = indexByNodeId(
      snapshot.interactions?.filter((item) => liveNodeIds.has(item.node_id))
    )
    patch.interactions = collections.interactions
  } else {
    const current = Object.values(collections.interactions)
    const retained = current.filter((item) => liveNodeIds.has(item.node_id))
    if (retained.length !== current.length) {
      rev.interactions += 1
      collections.interactions = indexByNodeId(retained)
      patch.interactions = collections.interactions
    }
  }
  return patch
}

export const applySnapshotPatch = (
  patch: SnapshotPatch,
  handlers: Pick<
    StoreEventHandlers,
    'setProjects' | 'setTasks' | 'setNodes' | 'setPresets' | 'setHandoffs' | 'setInteractions'
  >
) => {
  if (patch.projects) handlers.setProjects(patch.projects)
  if (patch.tasks) handlers.setTasks(patch.tasks)
  if (patch.nodes) handlers.setNodes(patch.nodes)
  if (patch.presets) handlers.setPresets(patch.presets)
  if (patch.handoffs) handlers.setHandoffs(() => patch.handoffs ?? {})
  if (patch.interactions) handlers.setInteractions(patch.interactions)
}
