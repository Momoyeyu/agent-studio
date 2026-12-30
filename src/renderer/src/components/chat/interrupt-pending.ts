import type { NodeInterruptResult } from '../../../../shared/types.ts'
import type { LocalChatEcho } from './chat-echo.ts'

export interface InterruptPendingToast {
  tone: 'success' | 'info' | 'error'
  message: string
}

export const INTERRUPT_PENDING_LABEL = '中断当前回合（不重发）'
export const INTERRUPT_REQUEST_FAILED = '中断请求失败，请检查终端'

/**
 * A `pending_sync` echo's bytes already sit in the CLI's own input queue and cannot be retracted,
 * so the only honest action is interrupting the running turn without sending anything again.
 */
export const canInterruptPendingEcho = (echo: LocalChatEcho): boolean =>
  echo.status === 'pending_sync'

export const pickNodeInterruptResult = (
  results: readonly NodeInterruptResult[],
  nodeId: string
): NodeInterruptResult | undefined =>
  results.find((result) => result.node_id === nodeId) ?? results[0]

export const describeInterruptPendingOutcome = (
  result: NodeInterruptResult | undefined
): InterruptPendingToast => {
  if (!result) return { tone: 'error', message: INTERRUPT_REQUEST_FAILED }
  if (result.interrupt === 'interrupted' || result.interrupt === 'steered') {
    return { tone: 'success', message: '已中断当前回合' }
  }
  if (result.interrupt === 'already_idle' || result.interrupt === 'not_running') {
    return { tone: 'info', message: '当前回合已结束' }
  }
  if (result.interrupt === 'still_busy') {
    return { tone: 'error', message: '未能中断，节点仍在工作' }
  }
  if (result.interrupt === 'blocked') {
    return { tone: 'error', message: '无法中断，请检查终端' }
  }
  return { tone: 'error', message: '未能中断，请检查终端' }
}
