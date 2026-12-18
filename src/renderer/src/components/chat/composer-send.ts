import {
  clearChatAttachments,
  enqueueChatEcho,
  getChatAttachments,
  getChatDraft,
  getNodeChatState,
  restoreChatAttachments,
  setChatDraft,
} from '../../store-chat.ts'
import { serializeDraftWithImages } from './chat-image-refs.ts'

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
  imagePaths: readonly string[]
  sendMessage: (input: ChatSendMessageInput) => Promise<unknown>
  onError?: () => void
}

/**
 * Optimistic, non-blocking submit: reads and clears live store state synchronously so a same-tick
 * second submit sees an empty draft, while a follow-up typed during the IPC round-trip sends freely.
 */
export const submitChatDraft = async ({
  taskId,
  nodeId,
  imagePaths,
  sendMessage,
  onError,
}: SubmitChatDraftInput): Promise<boolean> => {
  const draft = getChatDraft(nodeId)
  const attachments = getChatAttachments(nodeId)
  const body = serializeDraftWithImages(draft, [...imagePaths])
  if (!body) return false
  if (getNodeChatState(nodeId).capability !== 'terminal_fallback') {
    enqueueChatEcho(nodeId, body)
  }
  setChatDraft(nodeId, '')
  clearChatAttachments(nodeId)
  try {
    await sendMessage({
      task_id: taskId,
      from_node_id: null,
      targets: [nodeId],
      body,
      kind: 'user',
      auto_start: true,
    })
    return true
  } catch {
    if (!getChatDraft(nodeId)) {
      setChatDraft(nodeId, draft)
      restoreChatAttachments(nodeId, attachments)
    }
    onError?.()
    return false
  }
}
