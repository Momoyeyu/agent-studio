import { useSyncExternalStore } from 'react'
import type { AgentNode } from '../../shared/types.ts'

export interface NodeDirectoryEntry {
  id: string
  taskId: string
  name: string
  status: AgentNode['status']
  lastActiveAt: number | null
}

export interface NodeDirectorySnapshot {
  /** False until the first snapshot lands, so chips do not flash "deleted" during boot. */
  hydrated: boolean
  byId: ReadonlyMap<string, NodeDirectoryEntry>
  byTask: ReadonlyMap<string, readonly NodeDirectoryEntry[]>
}

const EMPTY_TASK_NODES: readonly NodeDirectoryEntry[] = []

const EMPTY_SNAPSHOT: NodeDirectorySnapshot = {
  hydrated: false,
  byId: new Map(),
  byTask: new Map(),
}

let snapshot: NodeDirectorySnapshot = EMPTY_SNAPSHOT
const listeners = new Set<() => void>()

const sameEntry = (a: NodeDirectoryEntry | undefined, b: NodeDirectoryEntry): boolean =>
  Boolean(
    a &&
      a.name === b.name &&
      a.status === b.status &&
      a.lastActiveAt === b.lastActiveAt &&
      a.taskId === b.taskId
  )

const sameList = (
  a: readonly NodeDirectoryEntry[] | undefined,
  b: readonly NodeDirectoryEntry[]
): boolean => Boolean(a && a.length === b.length && a.every((entry, index) => entry === b[index]))

/**
 * Mirrors the studio subscription's node list into a module store so rendered chips anywhere in
 * the tree (composer, sent bubbles, Report cards) resolve live names without prop drilling.
 * Unchanged entries keep their object identity so status ticks never re-render unrelated chips.
 */
export const rememberNodeDirectory = (nodes: readonly AgentNode[]): void => {
  const byId = new Map<string, NodeDirectoryEntry>()
  const taskBuckets = new Map<string, NodeDirectoryEntry[]>()
  let changed = !snapshot.hydrated || nodes.length !== snapshot.byId.size

  for (const node of nodes) {
    const previous = snapshot.byId.get(node.id)
    const entry: NodeDirectoryEntry =
      previous &&
      sameEntry(previous, {
        id: node.id,
        taskId: node.task_id,
        name: node.name,
        status: node.status,
        lastActiveAt: node.last_active_at,
      })
        ? previous
        : {
            id: node.id,
            taskId: node.task_id,
            name: node.name,
            status: node.status,
            lastActiveAt: node.last_active_at,
          }
    if (entry !== previous) changed = true
    byId.set(node.id, entry)
    const bucket = taskBuckets.get(node.task_id)
    if (bucket) bucket.push(entry)
    else taskBuckets.set(node.task_id, [entry])
  }

  const byTask = new Map<string, readonly NodeDirectoryEntry[]>()
  for (const [taskId, list] of taskBuckets) {
    const previous = snapshot.byTask.get(taskId)
    if (sameList(previous, list) && previous) byTask.set(taskId, previous)
    else {
      byTask.set(taskId, list)
      changed = true
    }
  }
  if (!changed && byTask.size === snapshot.byTask.size) return

  snapshot = { hydrated: true, byId, byTask }
  for (const listener of listeners) listener()
}

export const resetNodeDirectory = (): void => {
  if (snapshot === EMPTY_SNAPSHOT) return
  snapshot = EMPTY_SNAPSHOT
  for (const listener of listeners) listener()
}

export const getNodeDirectorySnapshot = (): NodeDirectorySnapshot => snapshot

export const subscribeNodeDirectory = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useNodeDirectoryEntry = (
  nodeId: string
): { entry: NodeDirectoryEntry | undefined; hydrated: boolean } => {
  const entry = useSyncExternalStore(subscribeNodeDirectory, () => snapshot.byId.get(nodeId))
  const hydrated = useSyncExternalStore(subscribeNodeDirectory, () => snapshot.hydrated)
  return { entry, hydrated }
}

export const useTaskNodeDirectory = (taskId: string): readonly NodeDirectoryEntry[] =>
  useSyncExternalStore(
    subscribeNodeDirectory,
    () => snapshot.byTask.get(taskId) ?? EMPTY_TASK_NODES
  )
