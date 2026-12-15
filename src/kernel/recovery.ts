import { availableParallelism } from 'node:os'
import type {
  RecoveryPhase,
  RecoverySettings,
  RecoverySource,
  RecoveryStatus,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { deliverRecoveredHandoff, getPendingHandoff } from './handoff-recovery.ts'
import type { PtyManager } from './pty-manager.ts'

export interface RecoveryManagerOptions {
  concurrency?: number
  staggerMs?: number
  readyTimeoutMs?: number
}

const defaultConcurrency = (): number => {
  const cores = availableParallelism()
  return process.platform === 'win32'
    ? Math.min(8, Math.max(4, Math.floor(cores / 2)))
    : Math.min(12, Math.max(4, cores))
}

const defaultStaggerMs = (): number => (process.platform === 'win32' ? 100 : 50)

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

export class RecoveryManager {
  private phase: RecoveryPhase = 'idle'
  private startedAt: number | null = null
  private finishedAt: number | null = null
  private runPromise: Promise<void> | null = null
  private cancelRequested = false
  private generation = 0
  private disposed = false
  private abortRun: (() => void) | null = null
  private runAborted: Promise<void> = Promise.resolve()
  private readonly pendingContinues = new Set<Promise<void>>()
  private readonly concurrency: number
  private readonly staggerMs: number
  private readonly readyTimeoutMs: number

  constructor(
    private readonly db: StudioDb,
    private readonly pty: PtyManager,
    private readonly broadcast: (status: RecoveryStatus) => void,
    options: RecoveryManagerOptions = {}
  ) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? defaultConcurrency()))
    this.staggerMs = Math.max(0, options.staggerMs ?? defaultStaggerMs())
    this.readyTimeoutMs = Math.max(500, options.readyTimeoutMs ?? 25000)
    if (this.db.hasPendingRecoveryEntries()) {
      this.startedAt = Date.now()
    }
  }

  getStatus(): RecoveryStatus {
    const items = this.db.listRecoveryEntries()
    let restored = 0
    let continueTargets = 0
    let continued = 0
    let failed = 0
    let skipped = 0
    let source: RecoverySource | null = null
    for (const item of items) {
      if (!source && (item.state === 'pending' || item.state === 'starting')) {
        source = item.source
      }
      if (item.state === 'restored' || item.state === 'continuing' || item.state === 'continued') {
        restored += 1
      }
      if (item.needs_continue && item.state !== 'skipped') continueTargets += 1
      if (item.state === 'continued') continued += 1
      if (item.state === 'failed') failed += 1
      if (item.state === 'skipped') skipped += 1
    }
    if (!source && items.length > 0) source = items[0]?.source ?? null
    return {
      phase: items.length === 0 && this.phase !== 'running' ? 'idle' : this.phase,
      source,
      total: items.length,
      restored,
      continue_targets: continueTargets,
      continued,
      failed,
      skipped,
      started_at: items.length === 0 ? null : this.startedAt,
      finished_at: items.length === 0 ? null : this.finishedAt,
      items,
    }
  }

  async start(options?: { force?: boolean; auto?: boolean }): Promise<void> {
    if (this.disposed) return
    if (this.runPromise) return this.runPromise
    const settings = this.db.getRecoverySettings()
    const items = this.db.listRecoveryEntries()
    const hasPending = items.some((item) => item.state === 'pending')
    if (this.cancelRequested && !options?.force && (options?.auto || !hasPending)) {
      return
    }
    if (items.length === 0) {
      this.phase = 'idle'
      return
    }
    if (!hasPending) {
      if (this.phase === 'idle' || this.phase === 'running') {
        this.phase = items.some((item) => item.state === 'cancelled') ? 'cancelled' : 'completed'
        this.finishedAt ??= Date.now()
        this.emit()
      }
      return
    }
    const gen = ++this.generation
    this.cancelRequested = false
    this.runAborted = new Promise<void>((resolve) => {
      this.abortRun = resolve
    })
    if (this.finishedAt !== null || !this.startedAt) this.startedAt = Date.now()
    this.finishedAt = null
    if (!options?.force && !settings.auto_restore_on_startup) {
      this.db.markRecoveryPendingWhere(['pending'], 'skipped')
      this.phase = 'completed'
      this.finishedAt = Date.now()
      this.emit()
      return
    }
    this.phase = 'running'
    this.emit()
    const run = this.runLoop(gen, settings).finally(() => {
      if (this.generation === gen) this.runPromise = null
    })
    this.runPromise = run
    return run
  }

  private async runLoop(gen: number, settings: RecoverySettings): Promise<void> {
    const queue = this.db
      .listRecoveryEntries()
      .filter((item) => item.state === 'pending')
      .map((item) => item.node_id)
    let cursor = 0
    const workerCount = Math.min(this.concurrency, queue.length)
    const workers = Array.from({ length: workerCount }, async (_, workerIndex) => {
      if (workerIndex > 0 && this.staggerMs > 0) {
        await sleep(workerIndex * this.staggerMs)
        if (this.cancelRequested || this.generation !== gen) return
      }
      while (!this.cancelRequested && this.generation === gen) {
        const index = cursor
        cursor += 1
        if (index >= queue.length) return
        const nodeId = queue[index]
        if (!nodeId) return
        await this.processItem(nodeId, gen, settings)
        if (index >= workerCount - 1 && this.staggerMs > 0) {
          await sleep(this.staggerMs)
          if (this.cancelRequested || this.generation !== gen) return
        }
      }
    })
    await Promise.all(workers)
    if (this.generation !== gen || this.disposed) return
    this.db.markRecoveryPendingWhere(
      ['pending', 'starting'],
      this.cancelRequested ? 'cancelled' : 'restored'
    )
    await Promise.allSettled([...this.pendingContinues])
    if (this.generation !== gen || this.disposed) return
    if (this.cancelRequested) {
      this.db.markRecoveryPendingWhere(['continuing'], 'cancelled')
    }
    this.phase = this.cancelRequested ? 'cancelled' : 'completed'
    this.finishedAt = Date.now()
    this.emit()
  }

  private async processItem(
    nodeId: string,
    gen: number,
    settings: RecoverySettings
  ): Promise<void> {
    try {
      const entry = this.db.getRecoveryEntry(nodeId)
      if (!entry || entry.state !== 'pending') return
      const node = this.db.getNode(nodeId)
      if (!node || !this.db.getTask(node.task_id)) {
        this.db.updateRecoveryEntry(nodeId, {
          state: 'skipped',
          error: '节点或所属任务已删除',
        })
        this.emit()
        return
      }

      const alreadyActive =
        this.pty.isLive(nodeId) ||
        node.status === 'starting' ||
        node.status === 'running' ||
        node.status === 'idle'
      if (!alreadyActive) {
        this.db.updateRecoveryEntry(nodeId, { state: 'starting', error: null })
        this.emit()
        try {
          await this.pty.start(nodeId)
        } catch (error) {
          if (this.disposed) return
          this.db.updateRecoveryEntry(nodeId, {
            state: 'failed',
            error: error instanceof Error ? error.message : String(error),
          })
          this.emit()
          return
        }
      }

      if (this.disposed || this.generation !== gen) return
      this.db.updateRecoveryEntry(nodeId, { state: 'restored', error: null })
      this.emit()

      const current = this.db.getRecoveryEntry(nodeId)
      if (getPendingHandoff(this.db, nodeId)) {
        // The handoff prompt already carries continuation instructions; deliver it instead of
        // a bare recovery `continue` so the restored agent does not receive two prompts.
        const claimedContinue =
          Boolean(current?.needs_continue && current.continued_at === null) &&
          this.db.claimRecoveryContinue(nodeId)
        const pending = deliverRecoveredHandoff({ db: this.db, pty: this.pty, nodeId })
          .then((result) => {
            if (this.disposed || !claimedContinue) return
            const ok = result === 'delivered' || result === 'queued'
            this.db.updateRecoveryEntry(nodeId, {
              state: ok ? 'continued' : 'restored',
              error: ok ? null : '接力提示补投失败，可手动重试接力',
            })
            this.emit()
          })
          .finally(() => {
            this.pendingContinues.delete(pending)
          })
        this.pendingContinues.add(pending)
        return
      }
      if (
        !current?.needs_continue ||
        !settings.auto_continue_interrupted ||
        current.continued_at !== null ||
        this.cancelRequested ||
        this.generation !== gen ||
        hasNodeDraft(this.db.db, nodeId)
      ) {
        return
      }

      const pending = this.continueAfterRestore(nodeId, gen).finally(() => {
        this.pendingContinues.delete(pending)
      })
      this.pendingContinues.add(pending)
    } catch (error) {
      if (this.disposed) return
      this.db.updateRecoveryEntry(nodeId, {
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
      this.emit()
    }
  }

  private async continueAfterRestore(nodeId: string, gen: number): Promise<void> {
    try {
      const readiness = await Promise.race([
        this.pty.waitUntilReadyForRecovery(nodeId, this.readyTimeoutMs),
        this.runAborted.then(() => null),
      ])
      if (!readiness || this.disposed || this.cancelRequested || this.generation !== gen) return
      if (!readiness.ready) {
        if (readiness.reason === 'stopped') {
          this.db.updateRecoveryEntry(nodeId, {
            state: 'failed',
            error: '进程恢复后已退出，未能自动续跑',
          })
        } else if (readiness.reason === 'timeout') {
          this.db.updateRecoveryEntry(nodeId, {
            state: 'restored',
            error: '等待命令提示符超时，已跳过自动 continue',
          })
        }
        this.emit()
        return
      }

      if (this.cancelRequested || hasNodeDraft(this.db.db, nodeId)) return
      if (!this.db.claimRecoveryContinue(nodeId)) return
      this.emit()
      const sent = await this.pty.sendRecoveryContinue(nodeId, readiness.incarnation)
      if (this.disposed || this.cancelRequested || this.generation !== gen) return
      this.db.updateRecoveryEntry(nodeId, {
        state: sent ? 'continued' : 'restored',
        error: sent ? null : 'continue 发送被终端状态阻塞，已跳过自动续跑',
      })
      this.emit()
    } catch (error) {
      if (this.disposed) return
      this.db.updateRecoveryEntry(nodeId, {
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
      this.emit()
    }
  }

  cancel(): RecoveryStatus {
    this.cancelRequested = true
    this.abortRun?.()
    if (this.disposed) return this.getStatus()
    this.db.markRecoveryPendingWhere(['pending'], 'cancelled')
    if (!this.runPromise) {
      const hasItems = this.db.listRecoveryEntries().length > 0
      if (hasItems) {
        if (!this.startedAt) this.startedAt = Date.now()
        this.phase = 'cancelled'
        this.finishedAt = Date.now()
      }
    }
    const status = this.getStatus()
    this.broadcast(status)
    return status
  }

  retryFailed(): RecoveryStatus {
    if (this.disposed) return this.getStatus()
    if (!this.runPromise) {
      this.db.markRecoveryPendingWhere(['failed'], 'pending')
      void this.start({ force: true })
    }
    const status = this.getStatus()
    this.broadcast(status)
    return status
  }

  dismiss(): RecoveryStatus {
    if (this.disposed) return this.getStatus()
    if (!this.runPromise) {
      this.db.clearFinishedRecoveryEntries()
      this.phase = 'idle'
      this.startedAt = null
      this.finishedAt = null
    }
    const status = this.getStatus()
    this.broadcast(status)
    return status
  }

  stop(): void {
    this.disposed = true
    this.cancelRequested = true
    this.generation += 1
    this.abortRun?.()
  }

  private emit(): void {
    if (this.disposed) return
    this.broadcast(this.getStatus())
  }
}
