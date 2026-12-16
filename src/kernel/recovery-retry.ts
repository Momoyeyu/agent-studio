import { isAbnormalExitStatus } from '../shared/node-status.ts'
import type { StudioDb } from './db.ts'
import { hasNodeDraft } from './db-drafts.ts'
import type { PtyManager } from './pty-manager.ts'

type RecoveryPty = Pick<
  PtyManager,
  | 'start'
  | 'isLive'
  | 'isStopping'
  | 'waitForProcessExit'
  | 'waitUntilReadyForRecovery'
  | 'sendRecoveryContinue'
>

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

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

// Leftover `failed` rows are preserved across shutdowns so their context survives a crash loop;
// re-queue only nodes still sitting on an abnormal exit, leaving user-stopped or clean exits alone.
export const requeueFailedRecoveryEntries = (db: StudioDb, pty: RecoveryPty): void => {
  for (const item of db.listRecoveryEntries()) {
    if (item.state !== 'failed' || pty.isLive(item.node_id)) continue
    const node = db.getNode(item.node_id)
    if (!node || !db.getTask(node.task_id)) continue
    if (!isAbnormalExitStatus(node.status, node.exit_code)) continue
    db.updateRecoveryEntry(item.node_id, { state: 'pending', error: null })
  }
}

export class RecoveryRetrier {
  constructor(private readonly options: RecoveryRetrierOptions) {}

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

  private async waitBackoff(): Promise<boolean> {
    if (this.options.isCancelled()) return false
    if (this.options.retryDelayMs > 0) {
      await Promise.race([delay(this.options.retryDelayMs), this.options.getRunAborted()])
    }
    return !this.options.isCancelled()
  }

  private canRetryEarlyExit(nodeId: string): boolean {
    if (this.options.isCancelled() || this.pty.isLive(nodeId) || this.pty.isStopping?.(nodeId)) {
      return false
    }
    const status = this.db.getNode(nodeId)?.status
    return status !== undefined && status !== 'stopped'
  }

  async startWithRetry(nodeId: string): Promise<void> {
    try {
      await this.pty.start(nodeId)
      return
    } catch (firstError) {
      if (this.options.isCancelled() || this.pty.isLive(nodeId)) throw firstError
      if (!(await this.waitBackoff())) throw firstError
      await this.pty.start(nodeId)
    }
  }

  async restartAfterEarlyExit(nodeId: string): Promise<boolean> {
    if (!this.canRetryEarlyExit(nodeId)) return false
    if (!(await this.waitBackoff()) || !this.canRetryEarlyExit(nodeId)) return false
    try {
      this.db.updateRecoveryEntry(nodeId, { state: 'starting', error: null })
      this.options.emit()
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
