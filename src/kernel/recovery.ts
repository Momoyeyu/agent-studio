import { availableParallelism } from 'node:os'
import type {
  AgentNode,
  RecoveryPhase,
  RecoverySettings,
  RecoverySource,
  RecoveryStatus,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { deliverRecoveredHandoff, getPendingHandoff } from './handoff-recovery.ts'
import type { PtyManager } from './pty-manager.ts'
import {
  isIdleSleepRecovery,
  RecoveryRetrier,
  type RecoveryRetrierOptions,
  requeueFailedRecoveryEntries,
} from './recovery-retry.ts'

export interface RecoveryManagerOptions {
  concurrency?: number
  staggerMs?: number
  readyTimeoutMs?: number
  retryDelayMs?: number
  survivalGraceMs?: number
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
  private readonly retrierOptions: Omit<
    RecoveryRetrierOptions,
    'db' | 'pty' | 'isCancelled' | 'getRunAborted' | 'emit'
  >

  constructor(
    private readonly db: StudioDb,
    private readonly pty: PtyManager,
    private readonly broadcast: (status: RecoveryStatus) => void,
    options: RecoveryManagerOptions = {}
  ) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? defaultConcurrency()))
    this.staggerMs = Math.max(0, options.staggerMs ?? defaultStaggerMs())
    this.retrierOptions = {
      readyTimeoutMs: Math.max(500, options.readyTimeoutMs ?? 25000),
      retryDelayMs: Math.max(0, options.retryDelayMs ?? 250),
      survivalGraceMs: Math.max(0, options.survivalGraceMs ?? 1500),
    }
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
    if (options?.auto && settings.auto_restore_on_startup && !this.cancelRequested) {
      requeueFailedRecoveryEntries(this.db, this.pty)
    }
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
    const retrier = new RecoveryRetrier({
      ...this.retrierOptions,
      db: this.db,
      pty: this.pty,
      isCancelled: () => this.disposed || this.cancelRequested || this.generation !== gen,
      getRunAborted: () => this.runAborted,
      emit: () => this.emit(),
    })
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
        await this.processItem(nodeId, gen, settings, retrier)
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
    while (this.pendingContinues.size > 0) {
      await Promise.allSettled([...this.pendingContinues])
    }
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
    settings: RecoverySettings,
    retrier: RecoveryRetrier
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

      const blocked = this.skipReason(node)
      if (blocked) {
        this.db.updateRecoveryEntry(nodeId, { state: 'skipped', error: blocked })
        this.emit()
        return
      }
      const alreadyActive =
        this.pty.isLive(nodeId) ||
        node.status === 'starting' ||
        node.status === 'running' ||
        node.status === 'idle'
      if (
        !alreadyActive &&
        isIdleSleepRecovery(this.db, entry, Boolean(getPendingHandoff(this.db, nodeId)))
      ) {
        this.db.updateRecoveryEntry(nodeId, { state: 'restored', error: null })
        this.emit()
        return
      }
      if (!alreadyActive && !(await this.startPendingNode(nodeId, retrier))) return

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
            if (this.db.getRecoveryEntry(nodeId)?.state === 'failed') return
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
        if (!alreadyActive) this.trackBackground(retrier.watchEarlyExit(nodeId))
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
        if (!alreadyActive) this.trackBackground(retrier.watchEarlyExit(nodeId))
        return
      }

      this.trackBackground(retrier.continueAfterRestore(nodeId, !alreadyActive))
    } catch (error) {
      if (!this.disposed) this.fail(nodeId, error)
    }
  }

  private skipReason(node: AgentNode): string | null {
    if (node.user_stopped === 1) return '用户已停止该节点'
    if (node.session_issue) return `会话异常：${node.session_issue}`
    return this.pty.lifecycle?.canAutoRestart?.(node.id) === false
      ? '本地服务启动熔断，已跳过自动恢复'
      : null
  }

  private async startPendingNode(nodeId: string, retrier: RecoveryRetrier): Promise<boolean> {
    this.db.updateRecoveryEntry(nodeId, { state: 'starting', error: null })
    this.db.updateNode(nodeId, { status: 'starting' })
    const activated = this.db.getNode(nodeId)
    const blocked = activated ? this.skipReason(activated) : '节点已删除'
    if (blocked) {
      this.db.updateRecoveryEntry(nodeId, { state: 'skipped', error: blocked })
      this.emit()
      return false
    }
    try {
      await retrier.startWithRetry(nodeId)
      return true
    } catch (error) {
      if (!this.disposed) {
        if (this.db.getNode(nodeId)?.status === 'starting') {
          this.db.updateNode(nodeId, { status: 'stopped' })
        }
        this.fail(nodeId, error)
      }
      return false
    }
  }

  private fail(nodeId: string, error: unknown): void {
    this.db.updateRecoveryEntry(nodeId, {
      state: 'failed',
      error: error instanceof Error ? error.message : String(error),
    })
    this.emit()
  }

  private trackBackground(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.pendingContinues.delete(tracked)
    })
    this.pendingContinues.add(tracked)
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
