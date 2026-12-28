import type { MessageDeliveryResult } from '../../shared/types.ts'

export const DELIVERY_REQUEST_FAILED = '请求失败，未确认送达，请检查终端'

export const describeDeliveryFailure = (result?: MessageDeliveryResult): string => {
  if (!result) return '未收到该节点的投递结果，请检查终端'
  if (result.reason === 'pasted_before_blocker') return '已贴未提交，请检查终端'
  if (result.reason === 'user_typing') return '终端有未发送的输入，请先发送或清空终端草稿'
  return '消息发送失败，请重试'
}

export const describeQueuedDelivery = (result: MessageDeliveryResult): string =>
  result.reason === 'still_busy' ? '节点仍在工作，消息已排队' : '消息已排队，等待节点处理'
