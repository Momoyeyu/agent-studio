import type { MessageDeliveryResult } from '../../../../shared/types.ts'
import { getChatNodeIdentity } from '../../chat-store-state.ts'
import {
  DELIVERY_REQUEST_FAILED,
  describeDeliveryFailure,
  describeQueuedDelivery,
  describeSendNowOutcome,
  isPtyDraftBlocked,
} from '../../message-delivery.ts'
import {
  enqueueChatEcho,
  getChatDraftSnapshot,
  getNodeChatState,
  saveFailedChatDraft,
  setChatDraftSnapshot,
  settleChatEcho,
} from '../../store-chat.ts'
import { clearVoicePolishRevert } from '../../voice-polish-revert.ts'
import { serializeDraftForSend } from './composer-doc.ts'
import type { RendererDeliveryResult } from './steer-queued.ts'

export interface ChatSendMessageInput {
  task_id: string
  from_node_id: null
  targets: string[]
  body: string
  kind: 'user'
  auto_start: true
  interrupt?: true
}

export interface SubmitChatDraftInput {
  taskId: string
  nodeId: string
  attachmentIds: readonly string[]
  imagePaths: readonly string[]
  sendMessage: (input: ChatSendMessageInput) => Promise<MessageDeliveryResult[]>
  sendNow?: boolean
  onError?: (message: string) => void
  onQueued?: (message: string) => void
  onSendNowOutcome?: (message: string) => void
  onPtyDraftBlocked?: (blocked: boolean) => void
}

/**
 * Optimistic, non-blocking submit: reads and clears live store state synchronously so a same-tick
 * second submit sees an empty draft, while a follow-up typed during the IPC round-trip sends freely.
 */
export const submitChatDraft = async ({
  taskId,
  nodeId,
  attachmentIds,
  imagePaths,
  sendMessage,
  sendNow = false,
  onError,
  onQueued,
  onSendNowOutcome,
  onPtyDraftBlocked,
}: SubmitChatDraftInput): Promise<boolean> => {
  const draft = getChatDraftSnapshot(nodeId)
  const nodeIdentity = getChatNodeIdentity(nodeId)
  const body = serializeDraftForSend(draft.text, attachmentIds, imagePaths)
  if (!body) return false
  const clearedDraft = { text: '', attachments: [] }
  setChatDraftSnapshot(nodeId, clearedDraft)
  clearVoicePolishRevert(nodeId)
  // ChatView hides the timeline (and echoes) for these capabilities; an echo here would stay
  // invisible and resurface as a ghost bubble if the capability later becomes readable.
  const { capability } = getNodeChatState(nodeId)
  const localId =
    capability === 'terminal_fallback' || capability === 'unsupported'
      ? undefined
      : enqueueChatEcho(nodeId, body)
  let result: MessageDeliveryResult | undefined
  let requestFailed = false
  try {
    const results = await sendMessage({
      task_id: taskId,
      from_node_id: null,
      targets: [nodeId],
      body,
      kind: 'user',
      auto_start: true,
      ...(sendNow ? { interrupt: true as const } : {}),
    })
    result = results.find((delivery) => delivery.node_id === nodeId)
  } catch {
    requestFailed = true
  }
  const isSameNode = getChatNodeIdentity(nodeId) === nodeIdentity
  const notifyAccepted = () => {
    if (!isSameNode) return
    onPtyDraftBlocked?.(false)
    if (sendNow && result) onSendNowOutcome?.(describeSendNowOutcome(result))
  }
  if (result?.delivery === 'delivered') {
    settleChatEcho(nodeId, localId, 'pending_sync')
    notifyAccepted()
    return true
  }
  if (result?.delivery === 'queued') {
    const queued: RendererDeliveryResult = result
    settleChatEcho(nodeId, localId, 'queued', {
      ...(queued.message_id ? { message_id: queued.message_id } : {}),
      ...(queued.reason ? { queued_reason: queued.reason } : {}),
    })
    if (sendNow) {
      notifyAccepted()
    } else {
      if (isSameNode) onPtyDraftBlocked?.(false)
      onQueued?.(describeQueuedDelivery(result))
    }
    return true
  }

  if (!isSameNode) return false
  settleChatEcho(nodeId, localId)
  const message = requestFailed ? DELIVERY_REQUEST_FAILED : describeDeliveryFailure(result)
  if (result?.reason !== 'pasted_before_blocker' && getChatDraftSnapshot(nodeId) === clearedDraft) {
    setChatDraftSnapshot(nodeId, draft)
  } else {
    saveFailedChatDraft(nodeId, draft, message)
  }
  if (!requestFailed && isPtyDraftBlocked(result)) {
    onPtyDraftBlocked?.(true)
  } else {
    onError?.(message)
  }
  return false
}
