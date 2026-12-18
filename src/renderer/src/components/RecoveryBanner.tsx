import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  RotateCw,
  Square,
  X,
} from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import { Button, cn, IconButton } from '@/ui'
import {
  formatRecoverySuccessSummary,
  getRecoveryProgress,
  resolveRecoveryBannerKind,
  selectRecoveryDetailEntries,
  shouldAutoDismissRecovery,
} from '../../../shared/recovery-types.ts'
import type { RecoveryEntry, RecoveryStatus } from '../../../shared/types.ts'

const AUTO_DISMISS_MS = 8000

const RECOVERY_ENTRY_STATE_LABEL: Record<RecoveryEntry['state'], string> = {
  pending: '等待恢复',
  starting: '正在启动',
  restored: '已启动',
  continuing: '正在发送 continue',
  continued: '已续跑',
  skipped: '已跳过',
  failed: '恢复失败',
  cancelled: '已取消',
  dormant: '休眠',
}

export interface RecoveryBannerProps {
  recoveryStatus: RecoveryStatus | null
  onCancel: () => Promise<void> | void
  onRetryFailed: () => Promise<void> | void
  onDismiss: () => Promise<void> | void
  onError?: (err: unknown) => void
}

const RunningRecoveryBanner = ({
  status,
  busy,
  onCancel,
}: {
  status: RecoveryStatus
  busy: boolean
  onCancel: () => void
}) => {
  const { progressPct } = getRecoveryProgress(status)
  const headline =
    status.source === 'crash' ? '检测到异常退出，正在恢复上次会话…' : '正在恢复上次运行中的 Agent…'

  return (
    <div
      data-testid="recovery-banner"
      data-phase={status.phase}
      className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-accent-soft/45 px-4 py-2 text-[12.5px] text-ink"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5 select-text">
        <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
        <span className="shrink-0 font-medium text-ink">{headline}</span>
        <div
          role="progressbar"
          aria-label="会话恢复进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct}
          className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-fill-2"
        >
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <span className="shrink-0 text-muted tabular-nums">
          已启动 {status.restored}/{status.total}
        </span>
        {status.continue_targets > 0 && (
          <span className="shrink-0 text-muted tabular-nums">
            · 续跑 {status.continued}/{status.continue_targets}
          </span>
        )}
      </div>
      <Button
        variant="ghost"
        size="sm"
        data-testid="recovery-cancel-btn"
        loading={busy}
        className="h-7 shrink-0 px-2.5 text-[12px]"
        onClick={onCancel}
      >
        <Square />
        停止恢复
      </Button>
    </div>
  )
}

const SuccessRecoveryBanner = ({
  status,
  onDismiss,
}: {
  status: RecoveryStatus
  onDismiss: () => void
}) => {
  const summary = formatRecoverySuccessSummary(status)
  return (
    <div
      data-testid="recovery-banner"
      data-phase={status.phase}
      className="flex shrink-0 items-center justify-between gap-3 border-b border-line bg-success-soft/70 px-4 py-2 text-[12.5px] text-ink"
    >
      <div className="flex min-w-0 items-center gap-2 select-text">
        <CheckCircle2 size={14} className="shrink-0 text-success" />
        <span className="truncate text-ink" title={summary}>
          {summary}
        </span>
      </div>
      <IconButton
        size="xs"
        tooltip="关闭提示"
        aria-label="关闭恢复提示"
        data-testid="recovery-dismiss-btn"
        className="shrink-0"
        onClick={onDismiss}
      >
        <X />
      </IconButton>
    </div>
  )
}

const FailedRecoveryBanner = ({
  status,
  expanded,
  busy,
  onToggleDetails,
  onRetry,
  onDismiss,
}: {
  status: RecoveryStatus
  expanded: boolean
  busy: boolean
  onToggleDetails: () => void
  onRetry: () => void
  onDismiss: () => void
}) => {
  const failed = status.failed
  const detailEntries = selectRecoveryDetailEntries(status.items)
  const headline =
    status.phase === 'cancelled'
      ? `已停止恢复：已启动 ${status.restored}/${status.total} 个 Agent${
          failed > 0 ? `，${failed} 个失败` : ''
        }`
      : `已恢复 ${status.restored}/${status.total} 个 Agent，${failed} 个恢复失败`

  return (
    <div
      data-testid="recovery-banner"
      data-phase={status.phase}
      className={cn(
        'shrink-0 border-b border-line px-4 py-2 text-[12.5px] text-ink',
        failed > 0 ? 'bg-danger-soft/80' : 'bg-panel'
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 select-text">
          <AlertCircle
            size={14}
            className={cn('shrink-0', failed > 0 ? 'text-danger' : 'text-warning')}
          />
          <span className="truncate font-medium text-ink" title={headline}>
            {headline}
          </span>
          {status.continue_targets > 0 && (
            <span className="shrink-0 text-muted tabular-nums">
              · 续跑 {status.continued}/{status.continue_targets}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {detailEntries.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-[12px]"
              aria-expanded={expanded}
              data-testid="recovery-details-toggle"
              onClick={onToggleDetails}
            >
              {expanded ? <ChevronUp /> : <ChevronDown />}
              {expanded ? '收起详情' : '查看详情'}
            </Button>
          )}
          {failed > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 text-[12px]"
              loading={busy}
              data-testid="recovery-retry-btn"
              onClick={onRetry}
            >
              <RotateCw />
              重试失败项
            </Button>
          )}
          <IconButton
            size="xs"
            tooltip="关闭提示"
            aria-label="关闭恢复提示"
            data-testid="recovery-dismiss-btn"
            onClick={onDismiss}
          >
            <X />
          </IconButton>
        </div>
      </div>
      {expanded && detailEntries.length > 0 && (
        <ul
          data-testid="recovery-details-list"
          className="as-scroll mt-2 max-h-36 space-y-1 overflow-y-auto rounded-[var(--as-radius-sm)] border border-line bg-panel/80 px-3 py-2 text-[12px] select-text"
        >
          {detailEntries.map((recoveryEntry) => {
            const reason =
              recoveryEntry.error?.trim() || RECOVERY_ENTRY_STATE_LABEL[recoveryEntry.state]
            return (
              <li key={recoveryEntry.node_id} className="flex items-baseline gap-2.5">
                <span className="shrink-0 font-medium text-ink">{recoveryEntry.node_name}</span>
                <span className="min-w-0 flex-1 truncate text-muted" title={reason}>
                  {reason}
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export const RecoveryBanner = memo(function RecoveryBanner({
  recoveryStatus,
  onCancel,
  onRetryFailed,
  onDismiss,
  onError,
}: RecoveryBannerProps) {
  const [expanded, setExpanded] = useState(false)
  const [busyAction, setBusyAction] = useState<'cancel' | 'retry' | null>(null)
  const [autoDismissedRun, setAutoDismissedRun] = useState<number | null>(null)

  const phase = recoveryStatus?.phase ?? 'idle'
  const startedAt = recoveryStatus?.started_at ?? null
  const finishedAt = recoveryStatus?.finished_at ?? null
  const bannerKind = resolveRecoveryBannerKind(recoveryStatus, autoDismissedRun)
  const autoDismiss = shouldAutoDismissRecovery(recoveryStatus)

  useEffect(() => {
    if (phase === 'running') {
      setAutoDismissedRun(null)
      setExpanded(false)
      setBusyAction(null)
    }
  }, [phase])

  useEffect(() => {
    if (!autoDismiss || startedAt === null) return
    const elapsed = finishedAt ? Math.max(0, Date.now() - finishedAt) : 0
    const remaining = Math.max(0, AUTO_DISMISS_MS - elapsed)
    const timer = window.setTimeout(() => {
      setAutoDismissedRun(startedAt)
      void Promise.resolve(onDismiss()).catch((err) => onError?.(err))
    }, remaining)
    return () => window.clearTimeout(timer)
  }, [autoDismiss, startedAt, finishedAt, onDismiss, onError])

  if (!recoveryStatus || bannerKind === 'hidden') return null

  const runAction = (kind: 'cancel' | 'retry', action: () => Promise<void> | void) => {
    if (busyAction) return
    setBusyAction(kind)
    void Promise.resolve(action())
      .catch((err) => onError?.(err))
      .finally(() => setBusyAction(null))
  }

  const handleDismiss = () => {
    void Promise.resolve(onDismiss()).catch((err) => onError?.(err))
  }

  if (bannerKind === 'running') {
    return (
      <RunningRecoveryBanner
        status={recoveryStatus}
        busy={busyAction === 'cancel'}
        onCancel={() => runAction('cancel', onCancel)}
      />
    )
  }
  if (bannerKind === 'success') {
    return <SuccessRecoveryBanner status={recoveryStatus} onDismiss={handleDismiss} />
  }
  return (
    <FailedRecoveryBanner
      status={recoveryStatus}
      expanded={expanded}
      busy={busyAction === 'retry'}
      onToggleDetails={() => setExpanded((prev) => !prev)}
      onRetry={() => runAction('retry', onRetryFailed)}
      onDismiss={handleDismiss}
    />
  )
})
