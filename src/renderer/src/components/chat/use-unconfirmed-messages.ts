import { useCallback, useEffect, useRef, useState } from 'react'
import { useToast } from '@/ui'
import { api } from '../../api.ts'
import { onKernelReconnect } from '../../bridge/runtime.ts'
import {
  DELIVERY_REQUEST_FAILED,
  describeDeliveryFailure,
  describeQueuedDelivery,
} from '../../message-delivery.ts'
import {
  isMessagesChangedEvent,
  selectSilentLossMessages,
  shouldRefreshUnconfirmed,
  type UnconfirmedUserMessage,
} from '../../unconfirmed-messages.ts'

export interface UnconfirmedMessagesState {
  current: UnconfirmedUserMessage | null
  pendingCount: number
  isActing: boolean
  handleResend: () => void
  handleDismiss: () => void
}

/**
 * Loads silently-lost direct user prompts for one node. Querying is automatic; re-sending and
 * dismissing only ever run from an explicit button click.
 */
export const useUnconfirmedMessages = (nodeId: string): UnconfirmedMessagesState => {
  const toast = useToast()
  const [items, setItems] = useState<UnconfirmedUserMessage[]>([])
  const [isActing, setIsActing] = useState(false)
  const [loadedNodeId, setLoadedNodeId] = useState(nodeId)
  if (loadedNodeId !== nodeId) {
    setLoadedNodeId(nodeId)
    setItems([])
    setIsActing(false)
  }
  const querySeqRef = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++querySeqRef.current
    try {
      const rows = await api.listUnconfirmedMessages({ nodeId })
      if (seq !== querySeqRef.current) return
      setItems(selectSilentLossMessages(Array.isArray(rows) ? rows : [], nodeId))
    } catch {
      // A failed query must never invent a loss notice; the next `messages` event retries.
    }
  }, [nodeId])

  useEffect(() => {
    void refresh()
    const unsubscribeEvents = api.onEvent((event) => {
      if (!isMessagesChangedEvent(event)) return
      if (!shouldRefreshUnconfirmed(event, nodeId)) return
      void refresh()
    })
    const unsubscribeReconnect = onKernelReconnect(() => {
      void refresh()
    })
    return () => {
      querySeqRef.current += 1
      unsubscribeEvents()
      unsubscribeReconnect()
    }
  }, [nodeId, refresh])

  const current = items[0] ?? null
  const removeItem = (messageId: string) => {
    setItems((prev) => prev.filter((item) => item.message_id !== messageId))
  }

  const handleResend = () => {
    if (!current || isActing) return
    const messageId = current.message_id
    setIsActing(true)
    void api
      .resendMessage(messageId)
      .then((result) => {
        if (result?.delivery === 'failed') {
          toast.error(describeDeliveryFailure(result))
          return
        }
        removeItem(messageId)
        if (result?.delivery === 'queued') {
          toast.info(describeQueuedDelivery(result))
          return
        }
        toast.success('已重新发送')
      })
      .catch(() => {
        toast.error(DELIVERY_REQUEST_FAILED)
      })
      .finally(() => {
        setIsActing(false)
        void refresh()
      })
  }

  const handleDismiss = () => {
    if (!current || isActing) return
    const messageId = current.message_id
    setIsActing(true)
    void api
      .dismissMessage(messageId)
      .then(() => {
        // Dismiss only clears the notice; it never claims the prompt reached the agent.
        removeItem(messageId)
      })
      .catch(() => {
        toast.error('操作失败，请重试')
      })
      .finally(() => {
        setIsActing(false)
      })
  }

  return { current, pendingCount: items.length, isActing, handleResend, handleDismiss }
}
