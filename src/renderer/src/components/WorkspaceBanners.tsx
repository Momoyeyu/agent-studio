import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  MessageCircleQuestion,
  MessageSquareWarning,
  RotateCw,
  X,
} from 'lucide-react'
import { Button, cn, IconButton } from '@/ui'
import type { NodeHandoffState, NodeInteractionState } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { formatHandoffBannerText } from './handoff-status.ts'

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
  const isWorking = handoff.status === 'starting' || handoff.status === 'sending'
  const isWaiting = handoff.status === 'waiting_user'
  const isDelivered = handoff.status === 'delivered'
  const isFailed = handoff.status === 'failed'
  const statusText = formatHandoffBannerText(handoff)

  return (
    <div
      data-handoff-banner={handoff.status}
      className={cn(
        'flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2 text-[12.5px]',
        isDelivered
          ? 'bg-success-soft/70 text-ink'
          : isFailed
            ? 'bg-danger-soft/80 text-ink'
            : isWaiting
              ? 'bg-panel text-ink'
              : 'bg-accent-soft/45 text-ink'
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {isWorking ? (
          <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
        ) : isWaiting ? (
          <AlertCircle size={14} className="shrink-0 text-warning" />
        ) : isDelivered ? (
          <CheckCircle2 size={14} className="shrink-0 text-success" />
        ) : (
          <AlertCircle size={14} className="shrink-0 text-danger" />
        )}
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
  const detailText = escalated
    ? note
      ? `${note}（请直接在下方终端确认/回答，或回复上级）`
      : '请直接在下方终端确认/回答，或回复上级'
    : '（上级可代为处理，也可直接在终端操作）'

  return (
    <div
      data-interaction-banner={interaction.kind}
      data-interaction-escalated={escalated}
      className={cn(
        'flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-[12.5px]',
        escalated ? 'border-warning/25 bg-warning/10 text-ink' : 'border-line bg-panel text-ink'
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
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
