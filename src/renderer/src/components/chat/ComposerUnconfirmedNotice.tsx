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
      className="mb-2 grid grid-cols-[auto_auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-0.5 rounded-as-md border border-warning/30 bg-warning/5 px-2.5 py-1.5 text-[12px] @max-[420px]/chat:grid-cols-[auto_minmax(0,1fr)_auto_auto] @max-[256px]/chat:grid-cols-[minmax(0,1fr)_auto_auto] @max-[256px]/chat:gap-x-1"
    >
      <CircleAlert
        size={14}
        strokeWidth={1.75}
        aria-hidden="true"
        className="shrink-0 text-warning @max-[256px]/chat:hidden"
      />
      <span className="flex min-w-0 items-center gap-1 font-medium text-warning">
        <span className="truncate">{describeSilentLoss(message)}</span>
        {remaining && (
          <span className="shrink-0">
            <span className="@max-[320px]/chat:sr-only">{remaining}</span>
            <span
              aria-hidden="true"
              className="hidden rounded-as-xs bg-warning/10 px-1.5 tabular-nums @max-[320px]/chat:inline"
            >
              {pendingCount}
            </span>
          </span>
        )}
      </span>
      <span
        className="min-w-0 truncate text-muted select-text @max-[420px]/chat:col-span-full @max-[420px]/chat:row-start-2"
        title={message.body}
      >
        {summarizeUnconfirmedBody(message.body)}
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
