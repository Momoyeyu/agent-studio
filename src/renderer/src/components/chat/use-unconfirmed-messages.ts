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

export const useUnconfirmedMessages = (nodeId: string): UnconfirmedMessagesState => {
  const toast = useToast()
  const [items, setItems] = useState<UnconfirmedUserMessage[]>([])
  const [isActing, setIsActing] = useState(false)
  const pending = useRef<string | null>(null)
  const revision = useRef(0)

  const refresh = useCallback(async () => {
    const request = ++revision.current
    try {
      const rows = await api.listUnconfirmedMessages({ nodeId })
      if (request === revision.current && Array.isArray(rows)) {
        setItems(selectSilentLossMessages(rows, nodeId))
      }
    } catch {
      return
    }
  }, [nodeId])

  useEffect(() => {
    void refresh()
    const unsubscribeEvents = api.onEvent((event) => {
      if (isMessagesChangedEvent(event) && shouldRefreshUnconfirmed(event, nodeId)) void refresh()
    })
    const unsubscribeReconnect = onKernelReconnect(refresh)
    return () => {
      revision.current += 1
      pending.current = null
      unsubscribeEvents()
      unsubscribeReconnect()
    }
  }, [nodeId, refresh])

  const current = items[0] ?? null
  const act = async (action: 'resend' | 'dismiss') => {
    if (!current || pending.current) return
    const id = current.message_id
    pending.current = id
    revision.current += 1
    setIsActing(true)
    try {
      if (action === 'resend') {
        const result = await api.resendMessage(id)
        if (pending.current !== id) return
        if (result.delivery === 'failed') {
          toast.error(describeDeliveryFailure(result))
          return
        }
        if (result.delivery === 'queued') toast.info(describeQueuedDelivery(result))
        else toast.success('已重新发送')
      } else {
        await api.dismissMessage(id)
        if (pending.current !== id) return
      }
      revision.current += 1
      setItems((prev) => prev.filter((item) => item.message_id !== id))
    } catch {
      if (pending.current === id) {
        toast.error(action === 'resend' ? DELIVERY_REQUEST_FAILED : '操作失败，请重试')
      }
    } finally {
      if (pending.current === id) {
        pending.current = null
        setIsActing(false)
        if (action === 'resend') void refresh()
      }
    }
  }

  return {
    current,
    pendingCount: items.length,
    isActing,
    handleResend: () => void act('resend'),
    handleDismiss: () => void act('dismiss'),
  }
}
