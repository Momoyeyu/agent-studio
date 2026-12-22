import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSubscribeResult } from '../../src/shared/chat-types.ts'

const harness = vi.hoisted(() => {
  let listener: ((event: Record<string, unknown>) => void) | null = null
  const api = {
    onEvent: vi.fn((cb: (event: Record<string, unknown>) => void) => {
      listener = cb
      return () => {
        listener = null
      }
    }),
    subscribeChat: vi.fn(),
    unsubscribeChat: vi.fn(async () => undefined),
    releaseClipboardImage: vi.fn(async () => undefined),
  }
  return {
    api,
    emit(event: Record<string, unknown>) {
      listener?.(event)
    },
  }
})

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import {
  acquireChatSubscription,
  enqueueChatEcho,
  forgetChatNode,
  getNodeChatState,
  releaseChatSubscription,
} from '../../src/renderer/src/store-chat.ts'

const subscribeResult = (overrides: Partial<ChatSubscribeResult> = {}): ChatSubscribeResult => ({
  node_id: 'node-a',
  capability: 'terminal_fallback',
  segments: [],
  page: { node_id: 'node-a', items: [], has_more: false, oldest_seq: null },
  ...overrides,
})

const flushSubscribe = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('store-chat live fallback screen', () => {
  beforeEach(() => {
    for (const id of ['node-a', 'node-b', 'node-c']) {
      forgetChatNode(id)
    }
    vi.clearAllMocks()
  })

  it('hydrates fallback_screen from subscribe and applies empty-item screen deltas', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult({ fallback_screen: '$ ready' }))
    acquireChatSubscription('node-a')
    expect(getNodeChatState('node-a').loading).toBe(true)
    await flushSubscribe()

    expect(getNodeChatState('node-a').capability).toBe('terminal_fallback')
    expect(getNodeChatState('node-a').fallbackScreen).toBe('$ ready')
    expect(getNodeChatState('node-a').loading).toBe(false)

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
      fallback_screen: '$ ready\nhello world',
    })
    expect(getNodeChatState('node-a').fallbackScreen).toBe('$ ready\nhello world')

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
      fallback_screen: '',
    })
    expect(getNodeChatState('node-a').fallbackScreen).toBe('')
  })

  it('adopts structured chat and its paging cursor when a transcript first becomes available', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribeResult({ fallback_screen: 'terminal snapshot' })
    )
    acquireChatSubscription('node-a')
    await flushSubscribe()
    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      capability: 'jsonl',
      history: { oldest_seq: 7, has_more: true },
      items: [
        {
          id: 'last',
          kind: 'assistant',
          text: 'Ready',
          seq: 7,
          created_at: 1,
          segment_id: 's',
          turn_role: 'final',
        },
      ],
    })
    expect(getNodeChatState('node-a')).toMatchObject({
      capability: 'jsonl',
      fallbackScreen: null,
      oldestSeq: 7,
      hasMore: true,
      items: [{ text: 'Ready' }],
    })
  })

  it('preserves the current screen when a delta omits fallback_screen', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribeResult({ fallback_screen: 'screen v1' })
    )
    acquireChatSubscription('node-a')
    await flushSubscribe()

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
    })
    expect(getNodeChatState('node-a').fallbackScreen).toBe('screen v1')
  })

  it('isolates nodes and ignores deltas for unsubscribed nodes', async () => {
    harness.api.subscribeChat
      .mockResolvedValueOnce(subscribeResult({ node_id: 'node-a', fallback_screen: 'A0' }))
      .mockResolvedValueOnce(
        subscribeResult({
          node_id: 'node-b',
          page: { node_id: 'node-b', items: [], has_more: false, oldest_seq: null },
          fallback_screen: 'B0',
        })
      )
    acquireChatSubscription('node-a')
    acquireChatSubscription('node-b')
    await flushSubscribe()

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
      fallback_screen: 'A1',
    })
    harness.emit({
      type: 'chat_delta',
      node_id: 'node-c',
      task_id: 'task-1',
      items: [],
      fallback_screen: 'C1',
    })

    expect(getNodeChatState('node-a').fallbackScreen).toBe('A1')
    expect(getNodeChatState('node-b').fallbackScreen).toBe('B0')
    expect(getNodeChatState('node-c').fallbackScreen).toBe(null)
  })

  it('clears stale screens on release and when capability upgrades to structured chat', async () => {
    enqueueChatEcho('node-a', 'pending echo')
    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribeResult({ fallback_screen: 'old session screen' })
    )
    acquireChatSubscription('node-a')
    await flushSubscribe()

    expect(getNodeChatState('node-a').fallbackScreen).toBe('old session screen')
    expect(getNodeChatState('node-a').echoes).toMatchObject([{ text: 'pending echo' }])

    releaseChatSubscription('node-a')
    expect(getNodeChatState('node-a').fallbackScreen).toBe(null)
    expect(harness.api.unsubscribeChat).toHaveBeenCalledWith('node-a')

    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribeResult({
        capability: 'jsonl',
        fallback_screen: 'must not leak into jsonl',
      })
    )
    acquireChatSubscription('node-a')
    await flushSubscribe()
    expect(getNodeChatState('node-a').capability).toBe('jsonl')
    expect(getNodeChatState('node-a').fallbackScreen).toBe(null)
  })

  it('keeps fallback_screen and pending echoes while a supported CLI is waiting for its transcript', async () => {
    enqueueChatEcho('node-a', 'first prompt')
    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribeResult({ capability: 'waiting', fallback_screen: 'Welcome\n> first prompt' })
    )
    acquireChatSubscription('node-a')
    await flushSubscribe()

    expect(getNodeChatState('node-a').capability).toBe('waiting')
    expect(getNodeChatState('node-a').fallbackScreen).toBe('Welcome\n> first prompt')
    expect(getNodeChatState('node-a').echoes).toHaveLength(1)

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
      fallback_screen: 'Welcome\n> first prompt\nThinking…',
    })
    expect(getNodeChatState('node-a').fallbackScreen).toBe('Welcome\n> first prompt\nThinking…')
  })

  it('ignores fallback_screen deltas for structured jsonl nodes', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult({ capability: 'jsonl' }))
    acquireChatSubscription('node-a')
    await flushSubscribe()

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
      fallback_screen: 'live tui frame',
    })
    expect(getNodeChatState('node-a').fallbackScreen).toBe(null)
  })

  it('keeps the screen when ref-counted subscribers still hold the node', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribeResult({ fallback_screen: 'shared screen' })
    )
    acquireChatSubscription('node-a')
    acquireChatSubscription('node-a')
    await flushSubscribe()

    releaseChatSubscription('node-a')
    expect(getNodeChatState('node-a').fallbackScreen).toBe('shared screen')
    expect(harness.api.unsubscribeChat).not.toHaveBeenCalled()

    releaseChatSubscription('node-a')
    expect(getNodeChatState('node-a').fallbackScreen).toBe(null)
  })
})
