import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSubscribeResult, ChatTimelineItem } from '../../src/shared/chat-types.ts'
import type { NodeStatus } from '../../src/shared/types.ts'

const harness = vi.hoisted(() => {
  let listener: ((event: Record<string, unknown>) => void) | null = null
  const storage = new Map<string, string>()
  const sessionStorage = {
    getItem: vi.fn((key: string) => storage.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      storage.set(key, value)
    }),
    removeItem: vi.fn((key: string) => {
      storage.delete(key)
    }),
  }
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
    sendMessage: vi.fn(),
  }
  return {
    api,
    storage,
    sessionStorage,
    emit(event: Record<string, unknown>) {
      listener?.(event)
    },
  }
})

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import { reconcileChatEchoes } from '../../src/renderer/src/components/chat/chat-echo.ts'
import { resolveComposerGate } from '../../src/renderer/src/components/chat/composer-action.ts'
import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import {
  acquireChatSubscription,
  addChatAttachment,
  getChatAttachments,
  getChatDraft,
  getNodeChatState,
  releaseChatSubscription,
  setChatDraft,
  subscribeChatStore,
} from '../../src/renderer/src/store-chat.ts'

const subscribeResult = (overrides: Partial<ChatSubscribeResult> = {}): ChatSubscribeResult => ({
  node_id: 'node-a',
  capability: 'jsonl',
  segments: [],
  page: { node_id: 'node-a', items: [], has_more: false, oldest_seq: null },
  ...overrides,
})

const userItem = (id: string, seq: number, text: string, createdAt: number): ChatTimelineItem => ({
  id,
  segment_id: 'seg-1',
  seq,
  kind: 'user',
  created_at: createdAt,
  text,
})

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('composer and store stability (P0 send flicker regressions)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
    vi.stubGlobal('window', { sessionStorage: harness.sessionStorage })
    harness.storage.clear()
    for (const id of ['node-a', 'node-b']) releaseChatSubscription(id)
    setChatDraft('node-a', '')
    setChatDraft('node-b', '')
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('does not notify subscribers on no-op chat_delta events and isolates per-node state identity', async () => {
    harness.api.subscribeChat.mockResolvedValue(subscribeResult())
    acquireChatSubscription('node-a')
    acquireChatSubscription('node-b')
    await flushMicrotasks()

    let notifications = 0
    const unsubscribe = subscribeChatStore(() => {
      notifications += 1
    })
    const beforeA = getNodeChatState('node-a')

    harness.emit({ type: 'chat_delta', node_id: 'node-a', task_id: 'task-1', items: [] })
    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [],
      fallback_screen: 'spinner frame',
    })
    expect(notifications).toBe(0)
    expect(getNodeChatState('node-a')).toBe(beforeA)

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-b',
      task_id: 'task-1',
      items: [userItem('b-u1', 1, 'hello b', Date.now())],
    })
    expect(notifications).toBe(1)
    expect(getNodeChatState('node-a')).toBe(beforeA)
    expect(getNodeChatState('node-a').matchedItemIds).toBe(beforeA.matchedItemIds)
    expect(getNodeChatState('node-a').echoItemKeys).toBe(beforeA.echoItemKeys)
    unsubscribe()
  })

  it('keeps the optimistic echo local_id as the stable key for the reconciled user item', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult())
    acquireChatSubscription('node-a')
    await flushMicrotasks()

    let resolveSend: (() => void) | undefined
    harness.api.sendMessage.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        })
    )
    setChatDraft('node-a', 'fix the flaky test')
    const pending = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    const echo = getNodeChatState('node-a').echoes[0]
    expect(echo?.text).toBe('fix the flaky test')
    expect(getChatDraft('node-a')).toBe('')

    const official = userItem('u-official', 5, 'fix the flaky test', Date.now() + 200)
    harness.emit({ type: 'chat_delta', node_id: 'node-a', task_id: 'task-1', items: [official] })
    const afterMatch = getNodeChatState('node-a')
    expect(afterMatch.echoes).toEqual([])
    expect(afterMatch.echoItemKeys.get('u-official')).toBe(echo?.local_id)

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [{ ...official, kind: 'assistant', id: 'a1', seq: 6, text: 'on it' }],
    })
    const afterReply = getNodeChatState('node-a')
    expect(afterReply.echoItemKeys).toBe(afterMatch.echoItemKeys)
    expect(afterReply.echoItemKeys.get('u-official')).toBe(echo?.local_id)

    resolveSend?.()
    await expect(pending).resolves.toBe(true)
  })

  it('sends a follow-up typed during an in-flight IPC without blocking, and ignores same-tick double submit', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult())
    acquireChatSubscription('node-a')
    await flushMicrotasks()

    const resolvers: Array<() => void> = []
    harness.api.sendMessage.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
    )
    setChatDraft('node-a', 'first')
    const first = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    const duplicate = await submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    expect(duplicate).toBe(false)
    expect(harness.api.sendMessage).toHaveBeenCalledTimes(1)

    setChatDraft('node-a', 'second while first in flight')
    const second = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    expect(harness.api.sendMessage).toHaveBeenCalledTimes(2)
    expect(harness.api.sendMessage.mock.calls[1]?.[0]).toMatchObject({
      body: 'second while first in flight',
      auto_start: true,
      kind: 'user',
    })

    for (const resolve of resolvers) resolve()
    await Promise.all([first, second])
  })

  it('restores draft and attachments on failure only when the user has not typed a new draft', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult())
    acquireChatSubscription('node-a')
    await flushMicrotasks()

    const attachment = { filePath: '/tmp/as-test/img.png', name: 'img.png' }
    setChatDraft('node-a', 'look @[图片 1]')
    addChatAttachment('node-a', attachment)
    harness.api.sendMessage.mockRejectedValueOnce(new Error('offline'))
    const onError = vi.fn()
    const failed = await submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      imagePaths: ['/tmp/as-test/img.png'],
      sendMessage: harness.api.sendMessage,
      onError,
    })
    expect(failed).toBe(false)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(getChatDraft('node-a')).toBe('look @[图片 1]')
    expect(getChatAttachments('node-a')).toEqual([attachment])

    setChatDraft('node-a', 'retry')
    let rejectSend: ((err: Error) => void) | undefined
    harness.api.sendMessage.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject
        })
    )
    const inFlight = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    setChatDraft('node-a', 'newer draft')
    rejectSend?.(new Error('offline'))
    await inFlight
    expect(getChatDraft('node-a')).toBe('newer draft')
  })

  it('debounces sessionStorage draft writes off the keystroke path and clears immediately', () => {
    setChatDraft('node-b', 'h')
    setChatDraft('node-b', 'he')
    setChatDraft('node-b', 'hel')
    expect(harness.sessionStorage.setItem).not.toHaveBeenCalled()

    vi.advanceTimersByTime(200)
    expect(harness.sessionStorage.setItem).toHaveBeenCalledTimes(1)
    expect(harness.sessionStorage.setItem).toHaveBeenCalledWith(
      'agent-studio:chat-draft:node-b',
      'hel'
    )

    setChatDraft('node-b', '')
    expect(harness.sessionStorage.removeItem).toHaveBeenCalledWith('agent-studio:chat-draft:node-b')
  })

  it('never toggles textarea disabled across normal send and wake status transitions', () => {
    const transitions: Array<{ status: NodeStatus; exitCode: number | null }> = [
      { status: 'idle', exitCode: null },
      { status: 'running', exitCode: null },
      { status: 'idle', exitCode: null },
      { status: 'stopped', exitCode: null },
      { status: 'starting', exitCode: null },
      { status: 'running', exitCode: null },
      { status: 'exited', exitCode: 0 },
      { status: 'starting', exitCode: null },
      { status: 'running', exitCode: null },
    ]
    for (const step of transitions) {
      const gate = resolveComposerGate({
        status: step.status,
        exitCode: step.exitCode,
        sessionIssue: null,
        interactionPending: false,
      })
      expect(gate.canCompose).toBe(true)
      expect(gate.disabled).toBe(false)
    }
  })

  it('retains matched echo keys and set identity across unrelated reconcile passes', () => {
    const now = Date.now()
    const first = reconcileChatEchoes(
      [{ local_id: 'local-1', text: 'ping', sent_at: now, status: 'sending' }],
      [userItem('u1', 1, 'ping', now + 50)],
      new Set(),
      now + 100
    )
    expect(first.matchedKeys.get('u1')).toBe('local-1')

    const second = reconcileChatEchoes(
      first.echoes,
      [userItem('u1', 1, 'ping', now + 50)],
      first.matchedItemIds,
      now + 200,
      first.matchedKeys
    )
    expect(second.matchedItemIds).toBe(first.matchedItemIds)
    expect(second.matchedKeys).toBe(first.matchedKeys)
  })
})
