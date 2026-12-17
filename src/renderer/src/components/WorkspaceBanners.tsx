import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  MessageCircleQuestion,
  MessageSquareWarning,
  Moon,
  RotateCw,
  Undo2,
  X,
} from 'lucide-react'
import { Button, cn, IconButton } from '@/ui'
import type { AgentNode, NodeHandoffState, NodeInteractionState } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { DraftRestoredNotice } from '../hooks/useDecisionNotifications.ts'
import { describeSessionIssue } from '../session-issue.ts'
import { formatHandoffBannerText } from './handoff-status.ts'

export const DormantNodeHint = () => (
  <div
    role="status"
    data-node-dormant="true"
    className="pointer-events-none absolute top-3 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-panel/85 px-3 py-1 text-[12px] text-muted shadow-popover"
  >
    <Moon size={12} strokeWidth={1.75} aria-hidden="true" />
    休眠中 · 输入消息即唤醒
  </div>
)

const handoffSurfaceClass = (handoffStatus: NodeHandoffState['status']): string => {
  if (handoffStatus === 'delivered') return 'bg-success-soft/70 text-ink'
  if (handoffStatus === 'failed') return 'bg-danger-soft/80 text-ink'
  if (handoffStatus === 'waiting_user') return 'bg-panel text-ink'
  return 'bg-accent-soft/45 text-ink'
}

const HandoffStatusIcon = ({ handoffStatus }: { handoffStatus: NodeHandoffState['status'] }) => {
  if (handoffStatus === 'starting' || handoffStatus === 'sending') {
    return <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
  }
  if (handoffStatus === 'waiting_user') {
    return <AlertCircle size={14} className="shrink-0 text-warning" />
  }
  if (handoffStatus === 'delivered') {
    return <CheckCircle2 size={14} className="shrink-0 text-success" />
  }
  return <AlertCircle size={14} className="shrink-0 text-danger" />
}

const interactionDetailText = (escalated: boolean, note?: string): string => {
  if (!escalated) return '（上级可代为处理，也可直接在终端操作）'
  const prompt = '请直接在下方终端确认/回答，或回复上级'
  return note ? `${note}（${prompt}）` : prompt
}

export const HandoffBanner = ({
  handoff,
  retrying,
  onShowDetail,
  onRetry,
}: {
  handoff: NodeHandoffState
  retrying: boolean
  onShowDetail: () => void
  onRetry: () => void
}) => {
  const isWaiting = handoff.status === 'waiting_user'
  const isDelivered = handoff.status === 'delivered'
  const isFailed = handoff.status === 'failed'
  const statusText = formatHandoffBannerText(handoff)

  return (
    <div
      data-handoff-banner={handoff.status}
      className={cn(
        'flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2 text-[12.5px]',
        handoffSurfaceClass(handoff.status)
      )}
    >
      <div className="flex min-w-0 items-center gap-2 select-text">
        <HandoffStatusIcon handoffStatus={handoff.status} />
        <span className="shrink-0 font-medium text-ink">
          {handoff.from_label} → {handoff.to_label}
        </span>
        <span className="truncate text-muted" title={statusText}>
          {statusText}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button variant="ghost" size="sm" className="h-7 px-2.5 text-[12px]" onClick={onShowDetail}>
          <FileText />
          查看交接
        </Button>
        {(isFailed || isWaiting) && (
          <Button
            variant="secondary"
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            loading={retrying}
            onClick={onRetry}
          >
            <RotateCw />
            重试发送
          </Button>
        )}
        {(isDelivered || isFailed) && (
          <IconButton
            size="xs"
            tooltip="关闭提示"
            onClick={() => void api.dismissHandoff(handoff.node_id).catch(() => undefined)}
          >
            <X />
          </IconButton>
        )}
      </div>
    </div>
  )
}

export const SessionIssueBanner = ({
  node,
  busy,
  onRetry,
  onFreshStart,
}: {
  node: AgentNode
  busy: boolean
  onRetry: () => void
  onFreshStart: () => void
}) => {
  const info = describeSessionIssue(node.session_issue, node.session_issue_detail, node.session_id)
  if (!info) return null
  const danger = info.tone === 'danger'
  return (
    <div
      role="alert"
      data-session-issue={node.session_issue}
      className={cn(
        'flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-[12.5px] text-ink',
        danger ? 'border-danger/25 bg-danger/10' : 'border-warning/25 bg-warning/10'
      )}
    >
      <div className="flex min-w-0 items-center gap-2 select-text">
        <AlertCircle
          size={14}
          className={cn('shrink-0', danger ? 'text-danger' : 'text-warning')}
        />
        <span className="shrink-0 font-medium">{info.bannerTitle}</span>
        <span className="min-w-0 truncate text-muted" title={info.description}>
          {info.description}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {info.canFreshStart && (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            disabled={busy}
            onClick={onFreshStart}
          >
            以新会话启动
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          className="h-7 px-2.5 text-[12px]"
          loading={busy}
          onClick={onRetry}
        >
          <RotateCw />
          {info.retryLabel}
        </Button>
      </div>
    </div>
  )
}

export const InteractionBanner = ({
  interaction,
  onDismiss,
}: {
  interaction: NodeInteractionState
  onDismiss: () => void
}) => {
  const escalated = interaction.escalated_to_user
  const note = interaction.escalation_note?.replace(/\s+/g, ' ').trim()
  const titleText = escalated
    ? `需要你决策 · ${interaction.label}`
    : `等待交互 · ${interaction.label}`
  const detailText = interactionDetailText(escalated, note)

  return (
    <div
      data-interaction-banner={interaction.kind}
      data-interaction-escalated={escalated}
      className={cn(
        'flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-[12.5px]',
        escalated ? 'border-warning/25 bg-warning/10 text-ink' : 'border-line bg-panel text-ink'
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 select-text">
        {escalated ? (
          <MessageSquareWarning size={14} strokeWidth={1.85} className="shrink-0 text-warning" />
        ) : (
          <MessageCircleQuestion size={14} strokeWidth={1.75} className="shrink-0 text-muted" />
        )}
        <span className="min-w-0 truncate font-medium text-ink" title={titleText}>
          {escalated ? (
            <>
              <span className="text-warning">需要你决策</span>
              <span className="text-faint"> · </span>
              {interaction.label}
            </>
          ) : (
            titleText
          )}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted" title={detailText}>
          {detailText}
        </span>
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 shrink-0 px-2.5 text-[12px]"
        aria-label="关闭交互提示"
        onClick={onDismiss}
      >
        <X />
        关闭
      </Button>
    </div>
  )
}

export const DraftRestoredToast = ({
  notice,
  onOpen,
  onDismiss,
}: {
  notice: DraftRestoredNotice
  onOpen: () => void
  onDismiss: () => void
}) => (
  <div
    role="status"
    data-testid="draft-restored-toast"
    className="motion-safe:animate-toast-in pointer-events-none fixed bottom-5 left-1/2 z-[145] flex max-w-[calc(100vw-40px)] -translate-x-1/2 items-center gap-1 rounded-[var(--as-radius-md)] border border-line bg-elevated py-1.5 pr-1.5 pl-3 text-ink shadow-popover"
  >
    <Undo2 size={14} strokeWidth={1.8} className="shrink-0 text-accent" />
    <button
      type="button"
      onClick={onOpen}
      className="pointer-events-auto flex min-w-0 cursor-pointer items-center gap-1.5 rounded px-1 py-1 text-left text-[12.5px] hover:text-accent"
    >
      <span className="shrink-0 font-medium">已恢复上次未发送的输入</span>
      <span className="truncate text-muted">
        · {notice.nodeName}（{notice.chars} 字符）· 点击查看
      </span>
    </button>
    <IconButton
      size="xs"
      tooltip="关闭提示"
      aria-label="关闭提示"
      onClick={onDismiss}
      className="pointer-events-auto shrink-0"
    >
      <X />
    </IconButton>
  </div>
)
