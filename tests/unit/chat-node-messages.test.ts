import { describe, expect, it } from 'vitest'
import {
  buildChatEntries,
  isLongChatMarkdown,
  outgoingDeliveryStatus,
  resolveChatNodePeer,
} from '../../src/renderer/src/components/chat/chat-node-messages.ts'
import type { ChatTimelineItem } from '../../src/shared/chat-types.ts'

const makeItem = (id: string, patch: Partial<ChatTimelineItem> = {}): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq: 1,
  kind: 'tool_call',
  created_at: null,
  text: '',
  tool: { name: 'Bash', summary: id, status: 'done' },
  ...patch,
})

describe('chat-node-messages', () => {
  it('resolves live node names and emoji by id, and falls back safely when deleted', () => {
    const nodes = [{ id: 'n-1', name: 'QA-Lead', emoji: '🧪' }]
    expect(resolveChatNodePeer('n-1', 'old-name', nodes)).toEqual({
      name: 'QA-Lead',
      emoji: '🧪',
      nodeId: 'n-1',
    })
    expect(resolveChatNodePeer('n-gone', '上级', nodes)).toEqual({
      name: '上级',
      emoji: null,
      nodeId: null,
    })
    expect(resolveChatNodePeer(null, 'worker-a', nodes)).toEqual({
      name: 'worker-a',
      emoji: null,
      nodeId: null,
    })
  })

  it('lifts outgoing studio messages out of tool groups and flushes adjacent buckets', () => {
    const entries = buildChatEntries([
      makeItem('t1', { group_id: 'g1' }),
      makeItem('t2', { group_id: 'g1' }),
      makeItem('m1', {
        group_id: 'g1',
        outgoing: {
          message_id: 'msg-1',
          to: 'Worker-1',
          to_id: 'n-2',
          kind: 'send',
          body: 'hello',
          delivery: 'delivered',
        },
      }),
      makeItem('t3', { group_id: 'g1' }),
    ])
    expect(entries.map((e) => e.kind)).toEqual(['tools', 'item', 'tools'])
    expect(entries[0]?.kind === 'tools' && entries[0].items.map((i) => i.id)).toEqual(['t1', 't2'])
    expect(entries[1]?.kind === 'item' && entries[1].item.id).toBe('m1')
    expect(entries[2]?.kind === 'tools' && entries[2].items.map((i) => i.id)).toEqual(['t3'])
  })

  it('detects long markdown and maps delivery states without guessing unknown ones', () => {
    expect(isLongChatMarkdown('short')).toBe(false)
    expect(isLongChatMarkdown('x'.repeat(1201))).toBe(true)
    expect(isLongChatMarkdown(Array.from({ length: 19 }, () => 'line').join('\n'))).toBe(true)
    expect(outgoingDeliveryStatus('pending')).toEqual({ label: '排队中', failed: false })
    expect(outgoingDeliveryStatus('delivered')).toEqual({ label: '已送达', failed: false })
    expect(outgoingDeliveryStatus('failed')).toEqual({ label: '投递失败', failed: true })
    expect(outgoingDeliveryStatus(null)).toBeNull()
  })
})
