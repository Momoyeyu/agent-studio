import { describe, expect, it } from 'vitest'
import {
  buildChatEntries,
  outgoingDeliveryStatus,
  resolveChatNodePeer,
  summarizeChatProcess,
} from '../../src/renderer/src/components/chat/chat-node-messages.ts'
import type { ChatTimelineItem } from '../../src/shared/chat-types.ts'

const makeItem = (id: string, patch: Partial<ChatTimelineItem> = {}): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq: 1,
  kind: 'tool_call',
  created_at: null,
  text: '',
  tool: { name: 'Bash', summary: `Bash ${id}`, status: 'done' },
  ...patch,
})

const entryShape = (items: ChatTimelineItem[]) =>
  buildChatEntries(items).map((entry) =>
    entry.kind === 'process'
      ? { kind: entry.kind, key: entry.key, ids: entry.items.map((i) => i.id) }
      : { kind: entry.kind, key: entry.key, ids: [entry.item.id] }
  )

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
  })

  it('collapses tools, thinking, outgoing messages and commentary into one process group before the final reply', () => {
    const entries = entryShape([
      makeItem('u1', { kind: 'user', text: '帮我跑测试', tool: undefined }),
      makeItem('a1', { kind: 'assistant', text: '先看看', turn_role: 'process', tool: undefined }),
      makeItem('t1', { group_id: 'g1' }),
      makeItem('th1', { kind: 'thinking', text: '思考中', tool: undefined }),
      makeItem('m1', {
        outgoing: {
          message_id: 'msg-1',
          to: 'Worker-1',
          to_id: 'n-2',
          kind: 'send',
          body: 'hello',
          delivery: 'delivered',
        },
      }),
      makeItem('a2', {
        kind: 'assistant',
        text: '测试已通过',
        turn_role: 'final',
        tool: undefined,
      }),
    ])
    expect(entries).toEqual([
      { kind: 'item', key: 'u1', ids: ['u1'] },
      { kind: 'process', key: 'process:a1', ids: ['a1', 't1', 'th1', 'm1'] },
      { kind: 'item', key: 'a2', ids: ['a2'] },
    ])
  })

  it('renders plain Q&A without any process bar and prefers explicit final over untagged assistant text', () => {
    expect(
      entryShape([
        makeItem('u1', { kind: 'user', text: '你好', tool: undefined }),
        makeItem('a1', { kind: 'assistant', text: '你好！', tool: undefined }),
      ])
    ).toEqual([
      { kind: 'item', key: 'u1', ids: ['u1'] },
      { kind: 'item', key: 'a1', ids: ['a1'] },
    ])

    expect(
      entryShape([
        makeItem('t1'),
        makeItem('a1', { kind: 'assistant', text: '过渡', tool: undefined }),
        makeItem('t2'),
        makeItem('a2', { kind: 'assistant', text: '结论', turn_role: 'final', tool: undefined }),
      ])
    ).toEqual([
      { kind: 'process', key: 'process:t1', ids: ['t1', 'a1', 't2'] },
      { kind: 'item', key: 'a2', ids: ['a2'] },
    ])
  })

  it('keeps running or interrupted process-only turns collapsed without inventing a final reply', () => {
    const running = [
      makeItem('u1', { kind: 'user', text: '跑一下', tool: undefined }),
      makeItem('a1', {
        kind: 'assistant',
        text: '开始执行',
        turn_role: 'process',
        tool: undefined,
      }),
      makeItem('t1', { tool: { name: 'Bash', summary: 'Bash pnpm test', status: 'running' } }),
    ]
    expect(entryShape(running)).toEqual([
      { kind: 'item', key: 'u1', ids: ['u1'] },
      { kind: 'process', key: 'process:a1', ids: ['a1', 't1'] },
    ])
    expect(summarizeChatProcess(running.slice(1))).toEqual({
      label: '正在执行 Bash pnpm test',
      running: true,
      failed: false,
    })
  })

  it('isolates turns across user prompts, node deliveries, system rows and session segments', () => {
    expect(
      entryShape([
        makeItem('t1', { segment_id: 's1' }),
        makeItem('t2', { segment_id: 's2' }),
        makeItem('u1', { kind: 'user', text: 'hi', tool: undefined, segment_id: 's2' }),
        makeItem('t3', { segment_id: 's2' }),
        makeItem('d1', {
          kind: 'system',
          deliveries: [{ from: 'Lead', from_id: 'n-1', kind: 'send', body: '派活' }],
        }),
        makeItem('t4'),
        makeItem('sys1', { kind: 'system', text: 'notice' }),
        makeItem('t5'),
      ])
    ).toEqual([
      { kind: 'process', key: 'process:t1', ids: ['t1'] },
      { kind: 'process', key: 'process:t2', ids: ['t2'] },
      { kind: 'item', key: 'u1', ids: ['u1'] },
      { kind: 'process', key: 'process:t3', ids: ['t3'] },
      { kind: 'item', key: 'd1', ids: ['d1'] },
      { kind: 'process', key: 'process:t4', ids: ['t4'] },
      { kind: 'item', key: 'sys1', ids: ['sys1'] },
      { kind: 'process', key: 'process:t5', ids: ['t5'] },
    ])
  })

  it('summarizes completed steps, flags failures, and maps delivery states conservatively', () => {
    expect(
      summarizeChatProcess([
        makeItem('t1'),
        makeItem('t2', { tool: { name: 'Bash', summary: 'Bash exit 1', status: 'error' } }),
      ])
    ).toEqual({ label: '2 个步骤', running: false, failed: true })
    expect(summarizeChatProcess([makeItem('t1')])).toEqual({
      label: 'Bash t1',
      running: false,
      failed: false,
    })
    expect(outgoingDeliveryStatus('pending')).toEqual({ label: '排队中', failed: false })
    expect(outgoingDeliveryStatus('delivered')).toEqual({ label: '已送达', failed: false })
    expect(outgoingDeliveryStatus('failed')).toEqual({ label: '投递失败', failed: true })
    expect(outgoingDeliveryStatus(null)).toBeNull()
  })
})
