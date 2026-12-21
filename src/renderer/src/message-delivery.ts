import type { MessageDeliveryResult } from '../../shared/types.ts'

export const describeDeliveryFailure = (result?: MessageDeliveryResult): string =>
  result?.reason === 'pasted_before_blocker' ? '已贴未提交，请检查终端' : '消息发送失败，请重试'

export const describeQueuedDelivery = (result: MessageDeliveryResult): string =>
  result.reason === 'still_busy' ? '节点仍在工作，消息已排队' : '消息已排队，等待节点处理'
