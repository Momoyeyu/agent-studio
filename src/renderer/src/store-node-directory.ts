import { useSyncExternalStore } from 'react'
import type { AgentNode, SessionIssue } from '../../shared/types.ts'
import type { NodePresenceInput } from './workspace-badges.ts'

export interface NodeDirectoryEntry {
  id: string
  taskId: string
  name: string
  status: AgentNode['status']
  sessionIssue: SessionIssue | null
  exitCode: number | null
  lastActiveAt: number | null
}

export const nodePresenceOf = (entry: NodeDirectoryEntry): NodePresenceInput => ({
  status: entry.status,
  session_issue: entry.sessionIssue,
  exit_code: entry.exitCode,
})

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
let labelRevision = 0
const listeners = new Set<() => void>()

const sameEntry = (a: NodeDirectoryEntry | undefined, b: NodeDirectoryEntry): boolean =>
  Boolean(
    a &&
      a.name === b.name &&
      a.status === b.status &&
      a.sessionIssue === b.sessionIssue &&
      a.exitCode === b.exitCode &&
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
  let labelsChanged = !snapshot.hydrated || nodes.length !== snapshot.byId.size
  let changed = labelsChanged

  for (const node of nodes) {
    const previous = snapshot.byId.get(node.id)
    if (previous?.name !== node.name) labelsChanged = true
    const next: NodeDirectoryEntry = {
      id: node.id,
      taskId: node.task_id,
      name: node.name,
      status: node.status,
      sessionIssue: node.session_issue ?? null,
      exitCode: node.exit_code ?? null,
      lastActiveAt: node.last_active_at,
    }
    const entry = previous && sameEntry(previous, next) ? previous : next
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

  if (labelsChanged) labelRevision++
  snapshot = { hydrated: true, byId, byTask }
  for (const listener of listeners) listener()
}

export const resetNodeDirectory = (): void => {
  if (snapshot === EMPTY_SNAPSHOT) return
  labelRevision++
  snapshot = EMPTY_SNAPSHOT
  for (const listener of listeners) listener()
}

// Composer chips only render names and membership. Ignore unrelated activity/status ticks.
export const getNodeLabelRevision = (): number => labelRevision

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

export const useTaskNodeDirectory = (taskId: string | null): readonly NodeDirectoryEntry[] =>
  useSyncExternalStore(
    subscribeNodeDirectory,
    () => (taskId ? snapshot.byTask.get(taskId) : undefined) ?? EMPTY_TASK_NODES
  )
