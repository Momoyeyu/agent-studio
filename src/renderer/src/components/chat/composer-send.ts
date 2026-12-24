import type { MessageDeliveryResult } from '../../../../shared/types.ts'
import { getChatNodeIdentity } from '../../chat-store-state.ts'
import {
  DELIVERY_REQUEST_FAILED,
  describeDeliveryFailure,
  describeQueuedDelivery,
} from '../../message-delivery.ts'
import {
  enqueueChatEcho,
  getChatDraftSnapshot,
  getNodeChatState,
  saveFailedChatDraft,
  setChatDraftSnapshot,
  settleChatEcho,
} from '../../store-chat.ts'
import { serializeDraftForSend } from './composer-doc.ts'

export interface ChatSendMessageInput {
  task_id: string
  from_node_id: null
  targets: string[]
  body: string
  kind: 'user'
  auto_start: true
}

export interface SubmitChatDraftInput {
  taskId: string
  nodeId: string
  attachmentIds: readonly string[]
  imagePaths: readonly string[]
  sendMessage: (input: ChatSendMessageInput) => Promise<MessageDeliveryResult[]>
  onError?: (message: string) => void
  onQueued?: (message: string) => void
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
  onError,
  onQueued,
}: SubmitChatDraftInput): Promise<boolean> => {
  const draft = getChatDraftSnapshot(nodeId)
  const nodeIdentity = getChatNodeIdentity(nodeId)
  const body = serializeDraftForSend(draft.text, attachmentIds, imagePaths)
  if (!body) return false
  const clearedDraft = { text: '', attachments: [] }
  setChatDraftSnapshot(nodeId, clearedDraft)
  const localId =
    getNodeChatState(nodeId).capability === 'terminal_fallback'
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
    })
    result = results.find((delivery) => delivery.node_id === nodeId)
  } catch {
    requestFailed = true
  }
  if (result?.delivery === 'delivered') {
    settleChatEcho(nodeId, localId, 'pending_sync')
    return true
  }
  if (result?.delivery === 'queued') {
    settleChatEcho(nodeId, localId, 'queued')
    onQueued?.(describeQueuedDelivery(result))
    return true
  }

  if (getChatNodeIdentity(nodeId) !== nodeIdentity) return false
  settleChatEcho(nodeId, localId)
  const message = requestFailed ? DELIVERY_REQUEST_FAILED : describeDeliveryFailure(result)
  if (result?.reason !== 'pasted_before_blocker' && getChatDraftSnapshot(nodeId) === clearedDraft) {
    setChatDraftSnapshot(nodeId, draft)
  } else {
    saveFailedChatDraft(nodeId, draft, message)
  }
  onError?.(message)
  return false
}
