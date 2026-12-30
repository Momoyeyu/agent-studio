import { CircleAlert, LoaderCircle, RotateCcw, X } from 'lucide-react'
import { IconButton } from '@/ui'
import {
  describeSilentLoss,
  summarizeUnconfirmedBody,
  type UnconfirmedUserMessage,
} from '../../unconfirmed-messages.ts'
import { useUnconfirmedMessages } from './use-unconfirmed-messages.ts'

interface ComposerUnconfirmedCardProps {
  message: UnconfirmedUserMessage
  pendingCount: number
  isActing: boolean
  onResend: () => void
  onDismiss: () => void
}

export const ComposerUnconfirmedCard = ({
  message,
  pendingCount,
  isActing,
  onResend,
  onDismiss,
}: ComposerUnconfirmedCardProps) => {
  const remaining = pendingCount > 1 ? `（还有 ${pendingCount - 1} 条）` : ''
  return (
    <div
      role="status"
      data-testid="composer-unconfirmed-notice"
      className="mb-2 flex items-center gap-2 rounded-as-md border border-warning/30 bg-warning/5 px-2.5 py-1.5 text-[12px]"
    >
      <CircleAlert
        size={14}
        strokeWidth={1.75}
        aria-hidden="true"
        className="shrink-0 text-warning"
      />
      <span className="min-w-0 flex-1 truncate text-warning select-text" title={message.body}>
        {describeSilentLoss(message)}：{summarizeUnconfirmedBody(message.body)}
        {remaining}
      </span>
      <IconButton
        size="xs"
        data-testid="composer-unconfirmed-resend"
        tooltip="重新发送"
        aria-label="重新发送"
        disabled={isActing}
        onClick={onResend}
      >
        {isActing ? <LoaderCircle className="motion-safe:animate-spin" /> : <RotateCcw />}
      </IconButton>
      <IconButton
        size="xs"
        data-testid="composer-unconfirmed-dismiss"
        tooltip="忽略"
        aria-label="忽略"
        disabled={isActing}
        onClick={onDismiss}
      >
        <X />
      </IconButton>
    </div>
  )
}

export const ComposerUnconfirmedNotice = ({ nodeId }: { nodeId: string }) => {
  const { current, pendingCount, isActing, handleResend, handleDismiss } =
    useUnconfirmedMessages(nodeId)
  if (!current) return null
  return (
    <ComposerUnconfirmedCard
      message={current}
      pendingCount={pendingCount}
      isActing={isActing}
      onResend={handleResend}
      onDismiss={handleDismiss}
    />
  )
}
