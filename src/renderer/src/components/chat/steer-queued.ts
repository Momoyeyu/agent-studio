import type { InterruptOutcome, MessageDeliveryResult } from '../../../../shared/types.ts'
import { settleChatEcho } from '../../store-chat.ts'
import type { LocalChatEcho } from './chat-echo.ts'

/** Mirrors the Kernel's `MessageDeliveryResult.message_id` until `shared/interrupt.ts` lands it. */
export type RendererDeliveryResult = MessageDeliveryResult & { message_id?: string }

/** Unifies with `shared/interrupt.ts` at integration. */
export type SteerQueuedStatus = 'steered' | 'already_delivering' | 'not_queued'

/** Unifies with `shared/interrupt.ts` at integration. */
export interface SteerQueuedResult {
  message_id: string
  node_id: string
  status: SteerQueuedStatus
  delivery?: 'delivered' | 'queued' | 'failed'
  reason?: string
  interrupt?: InterruptOutcome
}

export interface SteerQueuedToast {
  tone: 'success' | 'info' | 'error'
  message: string
}

/**
 * `queued` + `still_busy` means the bytes already sit in the CLI's own queue (only reachable after
 * an explicit steer); Studio cannot retract them, so steering again would duplicate the prompt.
 */
export const canSteerQueuedEcho = (echo: LocalChatEcho): boolean =>
  echo.status === 'queued' && Boolean(echo.message_id) && echo.queued_reason !== 'still_busy'

const describeSteeredDelivery = (result: SteerQueuedResult): string => {
  if (result.interrupt === 'steered') return '已注入当前回合'
  if (result.interrupt === 'interrupted') return '已中断并发送'
  if (result.interrupt === 'already_idle') return '节点已空闲，消息已发送'
  return '已发送'
}

export const describeSteerQueuedOutcome = (result: SteerQueuedResult): SteerQueuedToast => {
  if (result.status === 'already_delivering') {
    return { tone: 'info', message: '消息正在投递中，请稍候' }
  }
  if (result.status === 'not_queued') {
    return { tone: 'info', message: '消息已不在队列中' }
  }
  if (result.delivery === 'delivered') {
    return { tone: 'success', message: describeSteeredDelivery(result) }
  }
  if (result.delivery === 'queued') {
    const message =
      result.reason === 'still_busy' ? '节点仍在工作，消息已排队' : '消息已排队，等待节点处理'
    return { tone: 'info', message }
  }
  return { tone: 'error', message: '插话失败，请重试' }
}

/**
 * Settles the existing bubble in place. Non-`steered` and failed outcomes leave the echo untouched
 * so the timeline never shows a duplicate or orphaned bubble.
 */
export const applySteerQueuedResult = (
  nodeId: string,
  localId: string,
  result: SteerQueuedResult
): void => {
  if (result.status !== 'steered') return
  if (result.delivery === 'delivered') {
    settleChatEcho(nodeId, localId, 'pending_sync')
    return
  }
  if (result.delivery === 'queued') {
    settleChatEcho(nodeId, localId, 'queued', {
      message_id: result.message_id,
      ...(result.reason ? { queued_reason: result.reason } : {}),
    })
  }
}
