import { describe, expect, it } from 'vitest'
import {
  buildChatEntries,
  isEmptySystemTombstone,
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

  it('keeps all assistant commentary visible while grouping adjacent tools, thinking and outgoing into inline clusters', () => {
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
      { kind: 'item', key: 'a1', ids: ['a1'] },
      { kind: 'process', key: 'process:t1', ids: ['t1', 'th1', 'm1'] },
      { kind: 'item', key: 'a2', ids: ['a2'] },
    ])
  })

  it('renders plain Q&A without any process bar and splits tool runs around mid-turn assistant text', () => {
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
      { kind: 'process', key: 'process:t1', ids: ['t1'] },
      { kind: 'item', key: 'a1', ids: ['a1'] },
      { kind: 'process', key: 'process:t2', ids: ['t2'] },
      { kind: 'item', key: 'a2', ids: ['a2'] },
    ])
  })

  it('keeps running process turns visible with commentary and a live single-line action summary', () => {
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
      { kind: 'item', key: 'a1', ids: ['a1'] },
      { kind: 'process', key: 'process:t1', ids: ['t1'] },
    ])
    expect(summarizeChatProcess(running.slice(2))).toEqual({
      label: 'Bash pnpm test',
      running: true,
      failed: false,
    })
  })

  it('keeps error items outside process groups and surfaces a failed final tool inline', () => {
    const withApiError = buildChatEntries([
      makeItem('u1', { kind: 'user', text: '看图', tool: undefined }),
      makeItem('t1'),
      makeItem('t2', {
        tool: {
          name: 'Read',
          summary: 'Read /tmp/shot.png',
          status: 'error',
          output_tail: 'Image dimensions exceed max allowed size',
        },
      }),
      makeItem('err1', {
        kind: 'system',
        tool: undefined,
        text: 'API 错误 400 · 图片尺寸或体积超出模型限制',
        error: {
          title: 'API 错误 400 · 图片尺寸或体积超出模型限制',
          detail: 'API Error: 400 {"error":{"message":"image dimensions exceed"}}',
        },
      }),
    ])
    expect(withApiError.map((e) => e.kind)).toEqual(['item', 'process', 'item'])
    expect(withApiError[1]).toMatchObject({ key: 'process:t1' })
    expect(withApiError[2]).toMatchObject({ key: 'err1' })

    const abortedOnTool = buildChatEntries([
      makeItem('u1', { kind: 'user', text: '看图', tool: undefined }),
      makeItem('t1', {
        tool: {
          name: 'Read',
          summary: 'Read /tmp/shot.png',
          status: 'error',
          output_tail: 'Error: At least one of the image dimensions exceed max allowed size',
        },
      }),
    ])
    expect(abortedOnTool.map((e) => e.kind)).toEqual(['item', 'process', 'item'])
    const group = abortedOnTool[1]
    expect(group?.kind).toBe('process')
    if (group?.kind === 'process') {
      expect(group.hasTrailingError).toBe(true)
      expect(
        summarizeChatProcess(group.items, { hasTrailingError: group.hasTrailingError })
      ).toEqual({
        label: 'Read /tmp/shot.png',
        running: false,
        failed: true,
      })
    }
    const tail = abortedOnTool[2]
    expect(tail?.kind).toBe('item')
    if (tail?.kind === 'item') {
      expect(tail.item.error?.title).toBe('Read 失败 · 图片尺寸或体积超出模型限制')
      expect(tail.item.error?.detail).toContain('image dimensions exceed')
    }

    const recovered = buildChatEntries([
      makeItem('t1', {
        tool: { name: 'Grep', summary: 'Grep foo', status: 'error', output_tail: 'exit 1' },
      }),
      makeItem('a1', { kind: 'assistant', text: '没搜到，换个关键词', tool: undefined }),
    ])
    expect(recovered.map((e) => e.kind)).toEqual(['process', 'item'])

    const stillRunning = buildChatEntries(
      [
        makeItem('t1', {
          tool: { name: 'Grep', summary: 'Grep foo', status: 'error', output_tail: 'exit 1' },
        }),
      ],
      { turnActive: true }
    )
    expect(stillRunning.map((e) => e.kind)).toEqual(['process'])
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

  it('drops empty system tombstones from invalidated branches without splitting adjacent clusters', () => {
    const tombstone = (id: string) => makeItem(id, { kind: 'system', text: '  ', tool: undefined })
    expect(isEmptySystemTombstone(tombstone('x'))).toBe(true)
    expect(
      isEmptySystemTombstone(makeItem('n', { kind: 'system', text: '已撤回失效分支的对话' }))
    ).toBe(false)
    expect(
      isEmptySystemTombstone(
        makeItem('e', {
          kind: 'system',
          text: '',
          tool: undefined,
          error: { title: 'API Error' },
        })
      )
    ).toBe(false)
    expect(
      isEmptySystemTombstone(
        makeItem('d', {
          kind: 'system',
          text: '',
          tool: undefined,
          deliveries: [{ from: 'Lead', from_id: 'n-1', kind: 'send', body: '派活' }],
        })
      )
    ).toBe(false)

    expect(
      entryShape([
        makeItem('t1'),
        tombstone('dead-1'),
        makeItem('t2'),
        makeItem('notice', { kind: 'system', text: '已切换 Agent：coder', tool: undefined }),
        tombstone('dead-2'),
        makeItem('a1', { kind: 'assistant', text: 'new branch', tool: undefined }),
      ])
    ).toEqual([
      { kind: 'process', key: 'process:t1', ids: ['t1', 't2'] },
      { kind: 'item', key: 'notice', ids: ['notice'] },
      { kind: 'item', key: 'a1', ids: ['a1'] },
    ])
  })

  it('summarizes completed steps, surfaces failure reasons, and maps delivery states conservatively', () => {
    expect(
      summarizeChatProcess([
        makeItem('t1'),
        makeItem('t2', {
          tool: {
            name: 'Bash',
            summary: 'Bash pnpm test',
            status: 'error',
            output_tail: 'Error: Command failed with exit code 1',
          },
        }),
      ])
    ).toEqual({
      label: '2 个步骤',
      running: false,
      failed: true,
      errorTitle: 'Command failed with exit code 1',
    })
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

  it('ignores orphaned running tools when summarizeChatProcess is called with live: false', () => {
    const running = makeItem('t1', {
      tool: { name: 'run_command', summary: 'run_command echo agy', status: 'running' },
    })
    expect(summarizeChatProcess([running]).running).toBe(true)
    expect(summarizeChatProcess([running], { live: true }).running).toBe(true)
    expect(summarizeChatProcess([running], { live: false })).toEqual({
      label: 'run_command echo agy',
      running: false,
      failed: false,
    })
  })
})
