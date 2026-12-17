import { isAbnormalExitStatus } from '../shared/node-status.ts'
import type { RecoveryEntry } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import type { PtyManager } from './pty-manager.ts'
import { classifySpawnError } from './spawn-error-classifier.ts'
import { SpawnScheduler } from './spawn-scheduler.ts'

type RecoveryPty = Pick<
  PtyManager,
  | 'start'
  | 'isLive'
  | 'isStopping'
  | 'waitForProcessExit'
  | 'waitUntilReadyForRecovery'
  | 'sendRecoveryContinue'
> &
  Partial<Pick<PtyManager, 'spawnScheduler' | 'lifecycle'>>

export interface RecoveryRetrierOptions {
  db: StudioDb
  pty: RecoveryPty
  readyTimeoutMs: number
  retryDelayMs: number
  survivalGraceMs: number
  isCancelled: () => boolean
  getRunAborted: () => Promise<void>
  emit: () => void
}

// Leftover `failed` rows are preserved across shutdowns so their context survives a crash loop;
// re-queue only nodes still sitting on an abnormal exit, leaving user-stopped or clean exits alone.
export const requeueFailedRecoveryEntries = (db: StudioDb, pty: RecoveryPty): void => {
  for (const item of db.listRecoveryEntries()) {
    if (item.state !== 'failed' || pty.isLive(item.node_id)) continue
    const node = db.getNode(item.node_id)
    if (!node || !db.getTask(node.task_id)) continue
    if (node.user_stopped === 1 || node.session_issue) continue
    if (pty.lifecycle?.canAutoRestart(item.node_id) === false) continue
    if (!isAbnormalExitStatus(node.status, node.exit_code)) continue
    db.updateRecoveryEntry(item.node_id, { state: 'pending', error: null })
  }
}

export const isIdleSleepRecovery = (
  db: StudioDb,
  entry: RecoveryEntry,
  hasHandoff: boolean
): boolean =>
  entry.was_status === 'idle' &&
  !entry.needs_continue &&
  !entry.had_interaction &&
  !hasHandoff &&
  !hasNodeDraft(db.db, entry.node_id)

export class RecoveryRetrier {
  private readonly scheduler: SpawnScheduler

  constructor(private readonly options: RecoveryRetrierOptions) {
    this.scheduler =
      options.pty.spawnScheduler ?? new SpawnScheduler({ baseDelayMs: options.retryDelayMs })
  }

  private get db(): StudioDb {
    return this.options.db
  }

  private get pty(): RecoveryPty {
    return this.options.pty
  }

  private fail(nodeId: string, error: unknown): void {
    this.db.updateRecoveryEntry(nodeId, {
      state: 'failed',
      error: error instanceof Error ? error.message : String(error),
    })
    this.options.emit()
  }

  private canAutoRecover(nodeId: string): boolean {
    if (this.options.isCancelled()) return false
    const node = this.db.getNode(nodeId)
    if (!node || node.user_stopped === 1 || node.session_issue) return false
    return this.pty.lifecycle?.canAutoRestart(nodeId) !== false
  }

  private blockedReason(nodeId: string): string {
    const node = this.db.getNode(nodeId)
    if (node?.session_issue) return `session_issue:${node.session_issue}`
    if (node?.user_stopped === 1) return 'node_stopped_by_user'
    return 'auto_restart_blocked'
  }

  private waitBackoff(attempt: number): Promise<boolean> {
    return this.scheduler.waitBackoff(attempt, {
      baseDelayMs: this.options.retryDelayMs,
      isCancelled: this.options.isCancelled,
      runAborted: this.options.getRunAborted(),
    })
  }

  private canRetryEarlyExit(nodeId: string): boolean {
    if (this.options.isCancelled() || this.pty.isLive(nodeId) || this.pty.isStopping?.(nodeId)) {
      return false
    }
    if (!this.canAutoRecover(nodeId)) return false
    const status = this.db.getNode(nodeId)?.status
    return status !== undefined && status !== 'stopped'
  }

  async startWithRetry(nodeId: string): Promise<void> {
    if (!this.canAutoRecover(nodeId)) throw new Error(this.blockedReason(nodeId))
    await this.scheduler.retry(() => this.pty.start(nodeId), {
      maxAttempts: 2,
      baseDelayMs: this.options.retryDelayMs,
      shouldRetry: (error) => this.canAutoRecover(nodeId) && classifySpawnError(error).retryable,
      isCancelled: () => this.options.isCancelled() || this.pty.isLive(nodeId),
      runAborted: this.options.getRunAborted(),
    })
  }

  async restartAfterEarlyExit(nodeId: string): Promise<boolean> {
    if (!this.canRetryEarlyExit(nodeId)) return false
    if (!(await this.waitBackoff(0)) || !this.canRetryEarlyExit(nodeId)) return false
    try {
      this.db.updateRecoveryEntry(nodeId, { state: 'starting', error: null })
      this.options.emit()
      this.db.updateNode(nodeId, { status: 'starting' })
      await this.startWithRetry(nodeId)
      if (this.options.isCancelled()) return false
      this.db.updateRecoveryEntry(nodeId, { state: 'restored', error: null })
      this.options.emit()
      return true
    } catch (error) {
      if (!this.options.isCancelled()) this.fail(nodeId, error)
      return false
    }
  }

  // Nodes that do not await prompt readiness (idle / draft / handoff) would otherwise be marked
  // restored even if the CLI dies right after spawn. Watch briefly and retry one early exit.
  async watchEarlyExit(nodeId: string): Promise<void> {
    if (!this.pty.waitForProcessExit) return
    const waitExit = () =>
      Promise.race([
        this.pty.waitForProcessExit(nodeId, this.options.survivalGraceMs),
        this.options.getRunAborted().then(() => 'survived' as const),
      ])
    try {
      if ((await waitExit()) !== 'exited' || !this.canRetryEarlyExit(nodeId)) return
      if (!(await this.restartAfterEarlyExit(nodeId))) return
      if ((await waitExit()) === 'exited' && this.canRetryEarlyExit(nodeId)) {
        this.fail(nodeId, '进程恢复后立即退出，自动重试仍未存活')
      }
    } catch (error) {
      if (!this.options.isCancelled()) this.fail(nodeId, error)
    }
  }

  async continueAfterRestore(nodeId: string, allowEarlyExitRetry: boolean): Promise<void> {
    const cancelled = this.options.isCancelled
    try {
      const readiness = await Promise.race([
        this.pty.waitUntilReadyForRecovery(nodeId, this.options.readyTimeoutMs),
        this.options.getRunAborted().then(() => null),
      ])
      if (!readiness || cancelled()) return
      if (!readiness.ready) {
        if (readiness.reason === 'stopped') {
          if (allowEarlyExitRetry && (await this.restartAfterEarlyExit(nodeId)) && !cancelled()) {
            await this.continueAfterRestore(nodeId, false)
            return
          }
          if (cancelled()) return
          this.fail(nodeId, '进程恢复后已退出，未能自动续跑')
        } else if (readiness.reason === 'timeout') {
          this.db.updateRecoveryEntry(nodeId, {
            state: 'restored',
            error: '等待命令提示符超时，已跳过自动 continue',
          })
          this.options.emit()
        }
        return
      }

      if (cancelled() || hasNodeDraft(this.db.db, nodeId)) return
      if (!this.db.claimRecoveryContinue(nodeId)) return
      this.options.emit()
      const sent = await this.pty.sendRecoveryContinue(nodeId, readiness.incarnation)
      if (cancelled()) return
      this.db.updateRecoveryEntry(nodeId, {
        state: sent ? 'continued' : 'restored',
        error: sent ? null : 'continue 发送被终端状态阻塞，已跳过自动续跑',
      })
      this.options.emit()
    } catch (error) {
      if (!cancelled()) this.fail(nodeId, error)
    }
  }
}
