import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatSessionSegment,
  ChatSessionSegmentKind,
  ChatSubscribeResult,
  ChatTimelineItem,
} from '../../src/shared/chat-types.ts'
import type { StudioEvent } from '../../src/shared/types.ts'

const harness = vi.hoisted(() => ({
  listeners: new Set<(event: StudioEvent) => void>(),
  api: {
    subscribeChat: vi.fn<(nodeId: string) => Promise<ChatSubscribeResult>>(),
    unsubscribeChat: vi.fn(async (_nodeId: string) => ({ ok: true })),
    releaseClipboardImage: vi.fn(async (_input: { filePath: string }) => true),
    onEvent: (listener: (event: StudioEvent) => void) => {
      harness.listeners.add(listener)
      return () => harness.listeners.delete(listener)
    },
  },
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('../../src/renderer/src/bridge/runtime.ts', () => ({ onKernelReconnect: () => () => {} }))

import {
  acquireChatSubscription,
  getNodeChatState,
  releaseChatSubscription,
} from '../../src/renderer/src/store-chat.ts'

const emit = (event: StudioEvent) => {
  for (const listener of harness.listeners) listener(event)
}
const flush = async () => {
  for (let step = 0; step < 8; step += 1) await Promise.resolve()
}

const segment = (
  nodeId: string,
  seq: number,
  kind: ChatSessionSegmentKind
): ChatSessionSegment => ({
  id: `${nodeId}-seg-${seq}`,
  node_id: nodeId,
  task_id: 'task',
  seq,
  kind,
  preset_id: kind === 'handoff' ? 'codex' : 'claude',
  base_preset_id: null,
  session_id: kind === 'handoff' ? 'later' : 'prior',
  cwd: '/work',
  from_preset_id: kind === 'return' ? 'codex' : null,
  note: null,
  started_at: seq,
  ended_at: null,
})
const item = (seq: number, segmentId: string): ChatTimelineItem => ({
  seq,
  id: `item-${seq}`,
  text: `message ${seq}`,
  created_at: seq,
  kind: 'user',
  segment_id: segmentId,
})
const subscribed = (
  nodeId: string,
  items: ChatTimelineItem[],
  segments: ChatSessionSegment[]
): ChatSubscribeResult => ({
  node_id: nodeId,
  capability: 'jsonl',
  segments,
  page: { node_id: nodeId, items, oldest_seq: items[0]?.seq ?? null, has_more: false },
})
const reset = (nodeId: string, reason: 'handoff' | 'return', next: ChatSessionSegment) =>
  emit({ type: 'chat_reset', node_id: nodeId, task_id: 'task', reason, segment: next })

const open = new Set<string>()
const acquire = async (nodeId: string, result: ChatSubscribeResult) => {
  harness.api.subscribeChat.mockResolvedValueOnce(result)
  open.add(nodeId)
  acquireChatSubscription(nodeId)
  await flush()
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  for (const nodeId of open) releaseChatSubscription(nodeId)
  open.clear()
})

describe('chat reset after a handoff return', () => {
  it('re-reads the node timeline instead of merging the later session', async () => {
    const [launch, handoff, back] = [
      segment('a', 1, 'launch'),
      segment('a', 2, 'handoff'),
      segment('a', 3, 'return'),
    ]
    await acquire(
      'a',
      subscribed('a', [item(1, launch.id), item(2, handoff.id)], [launch, handoff])
    )
    expect(getNodeChatState('a').items.map(({ id }) => id)).toEqual(['item-1', 'item-2'])

    harness.api.subscribeChat.mockResolvedValueOnce(
      subscribed('a', [item(1, launch.id)], [launch, handoff, back])
    )
    reset('a', 'return', back)
    await flush()

    expect(harness.api.subscribeChat).toHaveBeenCalledTimes(2)
    const state = getNodeChatState('a')
    expect(state.loading).toBe(false)
    expect(state.items.map(({ id }) => id)).toEqual(['item-1'])
    expect(state.segments.map(({ kind }) => kind)).toEqual(['launch', 'handoff', 'return'])
  })

  it('keeps merging handoff resets without another subscription', async () => {
    const [launch, handoff] = [segment('b', 1, 'launch'), segment('b', 2, 'handoff')]
    await acquire('b', subscribed('b', [item(1, launch.id)], [launch]))
    reset('b', 'handoff', handoff)
    await flush()

    expect(harness.api.subscribeChat).toHaveBeenCalledTimes(1)
    expect(getNodeChatState('b').segments.map(({ kind }) => kind)).toEqual(['launch', 'handoff'])
    expect(getNodeChatState('b').items.map(({ id }) => id)).toEqual(['item-1'])
  })

  it('ignores return resets for nodes no view is reading', async () => {
    await acquire('c', subscribed('c', [], [segment('c', 1, 'launch')]))
    reset('unread', 'return', segment('unread', 3, 'return'))
    await flush()
    expect(harness.api.subscribeChat).toHaveBeenCalledTimes(1)
  })
})
