import { describe, expect, it } from 'vitest'
import {
  DELIVERY_REQUEST_FAILED,
  describeDeliveryFailure,
  describeQueuedDelivery,
} from '../../src/renderer/src/message-delivery.ts'

describe('message delivery copy', () => {
  it('explains how to unblock a chat send rejected by an unsent PTY draft', () => {
    expect(
      describeDeliveryFailure({
        node_id: 'n-1',
        name: 'worker',
        delivery: 'failed',
        reason: 'user_typing',
      })
    ).toBe('终端有未发送的输入，请先发送或清空终端草稿')
  })

  it('keeps existing failure and queued copy intact', () => {
    expect(describeDeliveryFailure(undefined)).toBe('未收到该节点的投递结果，请检查终端')
    expect(
      describeDeliveryFailure({
        node_id: 'n-1',
        name: 'worker',
        delivery: 'failed',
        reason: 'pasted_before_blocker',
      })
    ).toBe('已贴未提交，请检查终端')
    expect(
      describeDeliveryFailure({
        node_id: 'n-1',
        name: 'worker',
        delivery: 'failed',
        reason: 'interaction_blocked',
      })
    ).toBe('终端正在等待确认，请先在终端处理后再发送')
    expect(
      describeDeliveryFailure({
        node_id: 'n-1',
        name: 'worker',
        delivery: 'failed',
        reason: 'timeout',
      })
    ).toBe('消息发送失败，请重试')
    expect(DELIVERY_REQUEST_FAILED).toBe('请求失败，未确认送达，请检查终端')
    expect(
      describeQueuedDelivery({
        node_id: 'n-1',
        name: 'worker',
        delivery: 'queued',
        reason: 'still_busy',
      })
    ).toBe('节点仍在工作，消息已排队')
    expect(
      describeQueuedDelivery({
        node_id: 'n-1',
        name: 'worker',
        delivery: 'queued',
        reason: 'user_typing',
      })
    ).toBe('消息已排队，等待节点处理')
  })
})
