import { describe, expect, it } from 'vitest'
import { createKernelHttpApi } from '../../src/renderer/src/bridge/kernel-rpc-map.ts'
import { outgoingDeliveryStatus } from '../../src/renderer/src/components/chat/chat-node-messages.ts'
import {
  describeSilentLoss,
  isMessagesChangedEvent,
  isSilentLossMessage,
  selectSilentLossMessages,
  shouldRefreshUnconfirmed,
  summarizeUnconfirmedBody,
  type UnconfirmedUserMessage,
} from '../../src/renderer/src/unconfirmed-messages.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const makeRow = (overrides: Partial<UnconfirmedUserMessage> = {}): UnconfirmedUserMessage => ({
  message_id: 'm-1',
  task_id: 't-1',
  node_id: 'n-1',
  body: '请检查构建脚本',
  reason: 'not_in_session_log',
  created_at: 1_700_000_000_000,
  ...overrides,
})

describe('silent-loss message selection', () => {
  it('keeps not_in_session_log and kernel_restart rows for the requested node, oldest-first', () => {
    const rows = [
      makeRow({ message_id: 'm-1', reason: 'not_in_session_log', created_at: 10 }),
      makeRow({ message_id: 'm-2', reason: 'kernel_restart', created_at: 20 }),
    ]
    expect(selectSilentLossMessages(rows, 'n-1').map((row) => row.message_id)).toEqual([
      'm-1',
      'm-2',
    ])
  })

  it('drops write-time failure reasons already surfaced inline by composer-send', () => {
    const writeTimeReasons = [
      'user_typing',
      'pasted_before_blocker',
      'interaction_blocked',
      'still_busy',
      'process_exited',
      null,
    ]
    for (const reason of writeTimeReasons) {
      expect(isSilentLossMessage(makeRow({ reason }))).toBe(false)
      expect(selectSilentLossMessages([makeRow({ reason })], 'n-1')).toEqual([])
    }
  })

  it('ignores inherited Object properties and rows belonging to another node', () => {
    expect(isSilentLossMessage(makeRow({ reason: 'toString' }))).toBe(false)
    expect(isSilentLossMessage(makeRow({ reason: 'constructor' }))).toBe(false)
    expect(selectSilentLossMessages([makeRow({ node_id: 'n-2' })], 'n-1')).toEqual([])
  })

  it('labels each silent-loss reason and previews only the first line', () => {
    expect(describeSilentLoss(makeRow({ reason: 'not_in_session_log' }))).toBe('未送达 Agent')
    expect(describeSilentLoss(makeRow({ reason: 'kernel_restart' }))).toBe('重启中断，未送达')
    expect(describeSilentLoss(makeRow({ reason: 'unknown' }))).toBe('未送达 Agent')
    expect(summarizeUnconfirmedBody('  第一行内容\n第二行内容  ')).toBe('第一行内容')
    expect(summarizeUnconfirmedBody('   ')).toBe('（空消息）')
    const long = 'a'.repeat(40)
    expect(summarizeUnconfirmedBody(long)).toBe(`${'a'.repeat(28)}…`)
  })
})

describe('messages StudioEvent routing', () => {
  it('narrows messages events without matching other StudioEvents', () => {
    const messagesEvent: StudioEvent = { type: 'messages', task_id: 't-1', node_id: 'n-1' }
    const reportsEvent: StudioEvent = { type: 'reports', task_id: 't-1' }
    expect(isMessagesChangedEvent(messagesEvent)).toBe(true)
    expect(isMessagesChangedEvent(reportsEvent)).toBe(false)
  })

  it('re-queries when node_id is absent or matches the active node, and ignores other nodes', () => {
    expect(shouldRefreshUnconfirmed({ type: 'messages', task_id: 't-1' }, 'n-1')).toBe(true)
    expect(
      shouldRefreshUnconfirmed({ type: 'messages', task_id: 't-1', node_id: 'n-1' }, 'n-1')
    ).toBe(true)
    expect(
      shouldRefreshUnconfirmed({ type: 'messages', task_id: 't-1', node_id: 'n-2' }, 'n-1')
    ).toBe(false)
  })
})

describe('unconfirmed delivery status and bridge routes', () => {
  it('renders an explicit non-failed status for unconfirmed outgoing deliveries', () => {
    expect(outgoingDeliveryStatus('unconfirmed')).toEqual({ label: '待确认', failed: false })
    expect(outgoingDeliveryStatus('pending')).toEqual({ label: '排队中', failed: false })
    expect(outgoingDeliveryStatus('delivered')).toEqual({ label: '已送达', failed: false })
    expect(outgoingDeliveryStatus('failed')).toEqual({ label: '投递失败', failed: true })
    expect(outgoingDeliveryStatus(null)).toBeNull()
  })

  it('sends camelCase params on message.unconfirmed, message.resend, and message.dismiss', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> | undefined }> = []
    const api = createKernelHttpApi({
      call: async (method, body) => {
        calls.push({ method, body })
        return undefined as never
      },
      onUiSettingsChanged: () => {},
    })

    await api.listUnconfirmedMessages({ nodeId: 'n-1' })
    await api.listUnconfirmedMessages({ taskId: 't-1' })
    await api.resendMessage('m-1')
    await api.dismissMessage('m-2')

    expect(calls).toEqual([
      { method: 'message.unconfirmed', body: { nodeId: 'n-1' } },
      { method: 'message.unconfirmed', body: { taskId: 't-1' } },
      { method: 'message.resend', body: { messageId: 'm-1' } },
      { method: 'message.dismiss', body: { messageId: 'm-2' } },
    ])
  })
})
