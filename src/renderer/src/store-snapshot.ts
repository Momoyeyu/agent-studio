import type {
  AgentNode,
  CommandPreset,
  NodeHandoffState,
  NodeInteractionState,
  Project,
  StudioSnapshot,
  Task,
} from '../../shared/types.ts'
import type { CollectionRevisions, StoreCollections, StoreEventHandlers } from './store-events.ts'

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

export const reconcileStudioSnapshot = (
  collections: StoreCollections,
  snapshot: StudioSnapshot,
  startRevisions: CollectionRevisions
): SnapshotPatch => {
  const rev = collections.revisions
  const patch: SnapshotPatch = {}
  if (rev.projects === startRevisions.projects) {
    collections.projects = snapshot.projects
    patch.projects = snapshot.projects
  }
  if (rev.tasks === startRevisions.tasks) {
    collections.tasks = snapshot.tasks
    patch.tasks = snapshot.tasks
  }
  if (rev.nodes === startRevisions.nodes) {
    collections.nodes = snapshot.nodes
    patch.nodes = snapshot.nodes
  }
  if (rev.presets === startRevisions.presets) {
    patch.presets = snapshot.presets
  }
  if (rev.handoffs === startRevisions.handoffs && snapshot.handoffs) {
    patch.handoffs = indexByNodeId(snapshot.handoffs)
  }
  if (rev.interactions === startRevisions.interactions) {
    const interactions = indexByNodeId(snapshot.interactions)
    collections.interactions = interactions
    patch.interactions = interactions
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
