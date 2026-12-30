import { Check, LoaderCircle, Pencil, Zap } from 'lucide-react'
import { type ReactNode, useRef, useState } from 'react'
import { IconButton, useToast } from '@/ui'
import { api } from '../../api.ts'
import { DELIVERY_REQUEST_FAILED } from '../../message-delivery.ts'
import { ChatCopyButton } from './ChatMarkdown.tsx'
import type { LocalChatEcho } from './chat-echo.ts'
import { applySteerQueuedResult, describeSteerQueuedOutcome } from './steer-queued.ts'

export const ECHO_STATUS_LABELS: Record<LocalChatEcho['status'], string> = {
  sending: '发送中',
  queued: '已排队',
  pending_sync: '已发送，等待记录同步',
}

const EchoStatusIcon = ({ status }: { status: LocalChatEcho['status'] }) => (
  <span
    role="status"
    aria-label={ECHO_STATUS_LABELS[status]}
    title={ECHO_STATUS_LABELS[status]}
    className="inline-flex items-center text-faint select-none"
  >
    {status === 'sending' && (
      <LoaderCircle size={12} className="motion-safe:animate-spin" aria-hidden="true" />
    )}
    {status === 'queued' && ECHO_STATUS_LABELS.queued}
    {status === 'pending_sync' && <Check size={12} aria-hidden="true" />}
  </span>
)

/** Promotes one Studio-queued prompt to steer-now delivery on explicit click; never automatic. */
export const ChatEchoSteerButton = ({ nodeId, echo }: { nodeId: string; echo: LocalChatEcho }) => {
  const toast = useToast()
  const [isSteering, setIsSteering] = useState(false)
  const inFlightRef = useRef(false)
  const messageId = echo.message_id
  if (!messageId) return null

  const handleSteer = () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setIsSteering(true)
    void api
      .steerQueuedMessage({ messageId })
      .then((result) => {
        applySteerQueuedResult(nodeId, echo.local_id, result)
        const { tone, message } = describeSteerQueuedOutcome(result)
        toast[tone](message)
      })
      .catch(() => {
        toast.error(DELIVERY_REQUEST_FAILED)
      })
      .finally(() => {
        inFlightRef.current = false
        setIsSteering(false)
      })
  }

  return (
    <IconButton
      size="xs"
      data-testid="echo-steer-queued"
      tooltip="立即插话"
      tooltipSide="top"
      title="立即插话"
      aria-label="立即插话"
      disabled={isSteering}
      onClick={handleSteer}
      className="h-6 w-6 text-accent hover:bg-accent-soft hover:text-accent"
    >
      {isSteering ? (
        <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" />
      ) : (
        <Zap strokeWidth={1.75} aria-hidden="true" />
      )}
    </IconButton>
  )
}

export const PromptActions = ({
  text,
  status,
  steerAction,
  onEditPrompt,
}: {
  text: string
  status?: LocalChatEcho['status']
  steerAction?: ReactNode
  onEditPrompt?: (text: string) => void
}) => (
  <div className="flex items-center gap-0.5 select-none">
    {status && <EchoStatusIcon status={status} />}
    {steerAction}
    {onEditPrompt && (
      <IconButton
        size="xs"
        tooltip="重新编辑"
        tooltipSide="top"
        aria-label="重新编辑"
        onClick={() => onEditPrompt(text)}
        className="h-6 w-6 text-faint hover:text-ink"
      >
        <Pencil />
      </IconButton>
    )}
    <ChatCopyButton text={text} />
  </div>
)
