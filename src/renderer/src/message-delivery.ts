import type { MessageDeliveryResult } from '../../shared/types.ts'

export const DELIVERY_REQUEST_FAILED = '请求失败，未确认送达，请检查终端'

export const PTY_DRAFT_BLOCKED_MESSAGE = '终端有未发送的输入，请先发送或清空终端草稿'

export const isPtyDraftBlocked = (result?: MessageDeliveryResult): boolean =>
  result?.delivery === 'failed' && result.reason === 'user_typing'

export const describeDeliveryFailure = (result?: MessageDeliveryResult): string => {
  if (!result) return '未收到该节点的投递结果，请检查终端'
  if (result.reason === 'pasted_before_blocker') return '已贴未提交，请检查终端'
  if (result.reason === 'user_typing') return PTY_DRAFT_BLOCKED_MESSAGE
  if (result.reason === 'interaction_blocked') {
    return '终端正在等待确认，请先在终端处理后再发送'
  }
  return '消息发送失败，请重试'
}

export const describeQueuedDelivery = (result: MessageDeliveryResult): string =>
  result.reason === 'still_busy' ? '节点仍在工作，消息已排队' : '消息已排队，等待节点处理'

/** Post-send copy for ⌘/Ctrl+Enter; never claims injection unless the kernel reports it. */
export const describeSendNowOutcome = (result: MessageDeliveryResult): string => {
  if (result.delivery === 'queued') return '节点暂时无法立即接收，消息已排队'
  if (result.interrupt === 'steered') return '已注入当前回合'
  if (result.interrupt === 'interrupted') return '已中断并发送'
  if (result.interrupt === 'already_idle') return '节点已空闲，消息已发送'
  return '已发送'
}
