import type { StudioDb } from './db.ts'
import { classifySpawnError, type SpawnErrorClassification } from './spawn-error-classifier.ts'

export interface IncarnationGuard {
  incarnation: number
  isCurrent: () => boolean
}

export const formatSpawnFaultDetail = (fault: SpawnErrorClassification): string =>
  fault.recoveryHint ? `${fault.message}\n${fault.recoveryHint}` : fault.message

export const applyLocalServiceSpawnFault = (
  db: Pick<StudioDb, 'updateNode'>,
  nodeId: string,
  err: unknown
): SpawnErrorClassification => {
  const fault = classifySpawnError(err)
  if (fault.kind !== 'local_service') return fault
  db.updateNode(nodeId, {
    session_issue: 'spawn_fault',
    session_issue_detail: formatSpawnFaultDetail(fault),
  })
  return fault
}

/**
 * Tracks PTY start incarnations, in-flight launches, and shutdown state so stopAll() can cancel
 * and drain starts that have not registered a live PTY yet, and late async callbacks can tell
 * once the database has been closed.
 */
export class PtyLifecycle {
  private nextIncarnation = 0
  private readonly incarnations = new Map<string, number>()
  private readonly inFlightStarts = new Set<Promise<void>>()
  private readonly spawnFaultNodeIds = new Set<string>()
  private stoppingAll = false
  private closed = false

  get isShuttingDown(): boolean {
    return this.stoppingAll || this.closed
  }

  get isClosed(): boolean {
    return this.closed
  }

  startingNodeIds(): Iterable<string> {
    return this.incarnations.keys()
  }

  beginShutdown(): void {
    this.stoppingAll = true
  }

  endStopAll(): void {
    if (!this.closed) this.stoppingAll = false
  }

  markClosed(): void {
    this.stoppingAll = true
    this.closed = true
  }

  beginStart(nodeId: string): IncarnationGuard {
    if (this.stoppingAll || this.closed) throw new Error('Kernel is shutting down')
    this.spawnFaultNodeIds.delete(nodeId)
    const incarnation = ++this.nextIncarnation
    this.incarnations.set(nodeId, incarnation)
    return {
      incarnation,
      isCurrent: () =>
        !this.stoppingAll && !this.closed && this.incarnations.get(nodeId) === incarnation,
    }
  }

  markSpawnFault(nodeId: string): void {
    this.spawnFaultNodeIds.add(nodeId)
  }

  hasSpawnFault(nodeId: string): boolean {
    return this.spawnFaultNodeIds.has(nodeId)
  }

  canAutoRestart(nodeId: string): boolean {
    return !this.isShuttingDown && !this.spawnFaultNodeIds.has(nodeId)
  }

  trackStart(promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      this.inFlightStarts.delete(tracked)
    })
    this.inFlightStarts.add(tracked)
    return tracked
  }

  clear(nodeId: string, incarnation?: number): void {
    if (incarnation === undefined || this.incarnations.get(nodeId) === incarnation) {
      this.incarnations.delete(nodeId)
    }
  }

  async drainStarts(): Promise<void> {
    this.stoppingAll = true
    await Promise.allSettled([...this.inFlightStarts])
  }
}

export const createSpawnFaultHandler =
  (
    db: Pick<StudioDb, 'updateNode' | 'getNode'>,
    lifecycle: Pick<PtyLifecycle, 'isClosed' | 'markSpawnFault'>,
    onNodesChanged: (taskId: string) => void
  ) =>
  (nodeId: string, fault: SpawnErrorClassification): void => {
    if (lifecycle.isClosed) return
    applyLocalServiceSpawnFault(db, nodeId, fault)
    lifecycle.markSpawnFault(nodeId)
    const taskId = db.getNode(nodeId)?.task_id
    if (taskId) onNodesChanged(taskId)
  }
