export interface IncarnationGuard {
  incarnation: number
  isCurrent: () => boolean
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
    const incarnation = ++this.nextIncarnation
    this.incarnations.set(nodeId, incarnation)
    return {
      incarnation,
      isCurrent: () =>
        !this.stoppingAll && !this.closed && this.incarnations.get(nodeId) === incarnation,
    }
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
