import {
  Bot,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Clock,
  CornerUpRight,
  FileText,
  SendHorizontal,
} from 'lucide-react'
import { useMemo } from 'react'
import { cn } from '@/ui'
import type { ChatDeliveryInfo, ChatOutgoingMessageInfo } from '../../../../shared/chat-types.ts'
import { formatReportTimestamp } from '../../reports-types.ts'
import type { RendererMessageDelivery } from '../../unconfirmed-messages.ts'
import { ChatMarkdown } from './ChatMarkdown.tsx'
import { useChatRowDisclosure } from './chat-disclosure-scope.ts'
import {
  type ChatNodeLookup,
  type ChatNodePeer,
  outgoingDeliveryStatus,
  resolveChatNodePeer,
} from './chat-node-messages.ts'

interface NodeMessageProps {
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
}

const PeerName = ({
  peer,
  onSelectNode,
}: {
  peer: ChatNodePeer
  onSelectNode?: (nodeId: string) => void
}) => {
  const targetId = peer.nodeId
  if (!targetId || !onSelectNode) {
    return <span className="truncate font-medium text-ink">{peer.name}</span>
  }
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation()
        onSelectNode(targetId)
      }}
      className="truncate font-medium text-ink transition-colors hover:text-accent"
      title={peer.name}
    >
      {peer.name}
    </button>
  )
}

const DeliveryStatusIcon = ({ delivery }: { delivery: RendererMessageDelivery | null }) => {
  const status = outgoingDeliveryStatus(delivery)
  if (!status) return null
  return (
    <span
      role="img"
      title={status.label}
      aria-label={status.label}
      className="inline-flex shrink-0"
    >
      {delivery === 'pending' && <Clock size={12} className="text-faint" aria-hidden="true" />}
      {delivery === 'unconfirmed' && (
        <CircleDashed size={12} className="text-faint" aria-hidden="true" />
      )}
      {delivery === 'delivered' && (
        <CheckCheck size={12} className="text-faint" aria-hidden="true" />
      )}
      {delivery === 'failed' && (
        <CircleAlert size={12} className="text-danger" aria-hidden="true" />
      )}
    </span>
  )
}

export const ChatNodeMessageCard = ({
  delivery,
  createdAt,
  nodes,
  onSelectNode,
}: NodeMessageProps & {
  delivery: ChatDeliveryInfo
  createdAt: number | null
}) => {
  const peer = useMemo(
    () => resolveChatNodePeer(delivery.from_id, delivery.from, nodes),
    [delivery.from, delivery.from_id, nodes]
  )
  const timestamp = createdAt ? formatReportTimestamp(createdAt) : null
  const isReport = delivery.kind === 'report'
  const kindLabel = isReport ? '汇报' : '消息'

  return (
    <div className="max-w-[92%] rounded-[var(--as-radius-lg)] border border-line bg-fill-1 px-3.5 py-2.5 select-text cursor-text">
      <div className="mb-1.5 flex items-center gap-1.5 text-[12px] select-none">
        {peer.emoji ? (
          <span aria-hidden="true" className="shrink-0 text-[13px] leading-none">
            {peer.emoji}
          </span>
        ) : (
          <Bot size={12} aria-hidden="true" className="shrink-0 text-muted" />
        )}
        <PeerName peer={peer} onSelectNode={onSelectNode} />
        <span role="img" title={kindLabel} aria-label={kindLabel} className="inline-flex shrink-0">
          {isReport ? (
            <FileText size={12} aria-hidden="true" className="text-faint" />
          ) : (
            <SendHorizontal size={12} aria-hidden="true" className="text-faint" />
          )}
        </span>
        {timestamp?.relative && (
          <time title={timestamp.absolute} className="ml-auto shrink-0 text-[11px] text-faint">
            {timestamp.relative}
          </time>
        )}
      </div>
      <ChatMarkdown text={delivery.body} showCodeCopy />
    </div>
  )
}

export const OutgoingMessageRow = ({
  outgoing,
  nodes,
  onSelectNode,
  disclosureKey,
}: NodeMessageProps & {
  outgoing: ChatOutgoingMessageInfo
  disclosureKey?: string
}) => {
  const { open, toggle } = useChatRowDisclosure(disclosureKey)
  const peer = useMemo(
    () => resolveChatNodePeer(outgoing.to_id, outgoing.to, nodes),
    [nodes, outgoing.to, outgoing.to_id]
  )
  const hasBody = outgoing.body.trim().length > 0
  const isReport = outgoing.kind === 'report'

  return (
    <div className="max-w-[92%] rounded-[var(--as-radius-sm)] border border-line/70 bg-panel text-[12px]">
      <div className="flex min-w-0 items-center gap-1.5 px-2.5 py-1.5">
        <button
          type="button"
          disabled={!hasBody}
          aria-expanded={hasBody ? open : undefined}
          onClick={toggle}
          className={cn(
            'flex shrink-0 items-center gap-1.5 text-left text-muted',
            hasBody && 'cursor-pointer hover:text-ink'
          )}
        >
          {hasBody &&
            (open ? (
              <ChevronDown size={12} aria-hidden="true" className="text-faint" />
            ) : (
              <ChevronRight size={12} aria-hidden="true" className="text-faint" />
            ))}
          {isReport ? (
            <CornerUpRight size={12} aria-hidden="true" className="text-muted" />
          ) : (
            <SendHorizontal size={12} aria-hidden="true" className="text-muted" />
          )}
          <span>{isReport ? '汇报至' : '发送至'}</span>
        </button>
        <div className="min-w-0 flex-1 truncate">
          <PeerName peer={peer} onSelectNode={onSelectNode} />
        </div>
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          disabled={!hasBody}
          onClick={toggle}
          className={cn('inline-flex shrink-0', hasBody && 'cursor-pointer')}
        >
          <DeliveryStatusIcon delivery={outgoing.delivery} />
        </button>
      </div>
      {hasBody && open && (
        <div className="border-t border-line/60 px-2.5 py-2 select-text cursor-text">
          <ChatMarkdown text={outgoing.body} />
        </div>
      )}
    </div>
  )
}
