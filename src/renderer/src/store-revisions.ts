// Per-collection revisions guard snapshot hydration against newer live events;
// high-frequency `terminal` events intentionally never touch these counters (AGENTS.md invariant 6).
// Tasks and nodes also track per-scope revisions (per project / per task) so a live event for one
// scope during a reconnect snapshot does not discard gap changes for untouched scopes.
export interface CollectionRevisions {
  projects: number
  tasks: number
  nodes: number
  presets: number
  handoffs: number
  interactions: number
}

export interface ScopedRevisions {
  taskRevisionsByProject: Map<string | null, number>
  nodeRevisionsByTask: Map<string, number>
}

export interface SnapshotStartRevisions {
  revisions: CollectionRevisions
  taskRevisionsByProject: ReadonlyMap<string | null, number>
  nodeRevisionsByTask: ReadonlyMap<string, number>
}

export const createCollectionRevisions = (): CollectionRevisions => ({
  projects: 0,
  tasks: 0,
  nodes: 0,
  presets: 0,
  handoffs: 0,
  interactions: 0,
})

export const createScopedRevisions = (): ScopedRevisions => ({
  taskRevisionsByProject: new Map(),
  nodeRevisionsByTask: new Map(),
})

export const captureSnapshotStartRevisions = (
  revisions: CollectionRevisions,
  scoped: ScopedRevisions
): SnapshotStartRevisions => ({
  revisions: { ...revisions },
  taskRevisionsByProject: new Map(scoped.taskRevisionsByProject),
  nodeRevisionsByTask: new Map(scoped.nodeRevisionsByTask),
})

export const bumpScopedRevision = (
  revisions: Map<string | null, number>,
  scopeId: string | null
): void => {
  revisions.set(scopeId, (revisions.get(scopeId) ?? 0) + 1)
}

export const isScopeTouched = (
  current: ReadonlyMap<string | null, number>,
  start: ReadonlyMap<string | null, number>,
  scopeId: string | null
): boolean => (current.get(scopeId) ?? 0) !== (start.get(scopeId) ?? 0)
