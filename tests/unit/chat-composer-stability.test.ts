import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSubscribeResult, ChatTimelineItem } from '../../src/shared/chat-types.ts'
import type { MessageDeliveryResult, NodeStatus } from '../../src/shared/types.ts'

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
  removeChatAttachment,
  restoreFailedChatDraft,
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

const delivered = (nodeId: string): MessageDeliveryResult[] => [
  { node_id: nodeId, name: 'worker', delivery: 'delivered' },
]

describe('composer and store stability (P0 send flicker regressions)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
    vi.stubGlobal('window', { sessionStorage: harness.sessionStorage })
    harness.storage.clear()
    for (const id of ['node-a', 'node-b']) releaseChatSubscription(id)
    for (const { filePath } of getChatAttachments('node-a'))
      removeChatAttachment('node-a', filePath)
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
    unsubscribe()
  })

  it('replaces the optimistic echo with one official user item before the RPC settles', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult())
    acquireChatSubscription('node-a')
    await flushMicrotasks()

    const response = Promise.withResolvers<MessageDeliveryResult[]>()
    harness.api.sendMessage.mockReturnValueOnce(response.promise)
    setChatDraft('node-a', 'fix the flaky test')
    const pending = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      attachmentIds: [],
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
    expect(afterMatch.items.filter((item) => item.kind === 'user')).toEqual([official])

    harness.emit({
      type: 'chat_delta',
      node_id: 'node-a',
      task_id: 'task-1',
      items: [{ ...official, kind: 'assistant', id: 'a1', seq: 6, text: 'on it' }],
    })
    const afterReply = getNodeChatState('node-a')
    expect(afterReply.items.filter((item) => item.kind === 'user')).toEqual([official])
    expect(afterReply.echoes).toEqual([])

    response.resolve(delivered('node-a'))
    await expect(pending).resolves.toBe(true)
  })

  it('sends a follow-up typed during an in-flight IPC without blocking, and ignores same-tick double submit', async () => {
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult())
    acquireChatSubscription('node-a')
    await flushMicrotasks()

    const resolvers: Array<() => void> = []
    harness.api.sendMessage.mockImplementation(
      () =>
        new Promise<MessageDeliveryResult[]>((resolve) => {
          resolvers.push(() => resolve(delivered('node-a')))
        })
    )
    setChatDraft('node-a', 'first')
    const first = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      attachmentIds: [],
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    const duplicate = await submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      attachmentIds: [],
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    expect(duplicate).toBe(false)
    expect(harness.api.sendMessage).toHaveBeenCalledTimes(1)

    setChatDraft('node-a', 'second while first in flight')
    const second = submitChatDraft({
      taskId: 'task-1',
      nodeId: 'node-a',
      attachmentIds: [],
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

  it('keeps a real echo when an identical in-flight prompt fails after the record arrives', async () => {
    const nodeId = 'n-identical-overlap'
    harness.api.subscribeChat.mockResolvedValueOnce(subscribeResult({ node_id: nodeId }))
    acquireChatSubscription(nodeId)
    await flushMicrotasks()
    const first = Promise.withResolvers<MessageDeliveryResult[]>()
    const second = Promise.withResolvers<MessageDeliveryResult[]>()
    harness.api.sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const send = () => {
      setChatDraft(nodeId, '继续')
      return submitChatDraft({
        taskId: 'task-1',
        nodeId,
        attachmentIds: [],
        imagePaths: [],
        sendMessage: harness.api.sendMessage,
      })
    }
    const failed = send()
    const accepted = send()
    const official = userItem('u-identical', 5, '继续', Date.now() + 200)
    harness.emit({ type: 'chat_delta', task_id: 'task-1', node_id: nodeId, items: [official] })
    first.resolve([{ node_id: nodeId, name: 'worker', delivery: 'failed' }])
    second.resolve(delivered(nodeId))

    expect(await Promise.all([failed, accepted])).toEqual([false, true])
    const chat = getNodeChatState(nodeId)
    expect(chat.items).toEqual([official])
    expect(chat.echoes).toEqual([])
    expect(chat.composer.failedDrafts).toEqual([
      expect.objectContaining({ draft: { text: '继续', attachments: [] } }),
    ])
    expect(harness.api.sendMessage).toHaveBeenCalledTimes(2)
    releaseChatSubscription(nodeId)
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
      attachmentIds: ['/tmp/as-test/img.png'],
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
      attachmentIds: [],
      imagePaths: [],
      sendMessage: harness.api.sendMessage,
    })
    setChatDraft('node-a', 'newer draft')
    rejectSend?.(new Error('offline'))
    await inFlight
    expect(getChatDraft('node-a')).toBe('newer draft')
  })

  it('returns a business failure to the composer without leaving a fake sent echo', async () => {
    const nodeId = 'n-business-failed'
    setChatDraft(nodeId, '  原文 @[图片 1]  ')
    const attachment = { filePath: '/tmp/as-test/img.png', name: 'img.png' }
    addChatAttachment(nodeId, attachment)
    harness.api.sendMessage.mockResolvedValue([
      { node_id: nodeId, name: 'worker', delivery: 'failed', reason: 'cli_not_installed' },
    ])
    const onError = vi.fn()
    const ok = await submitChatDraft({
      taskId: 'task-1',
      nodeId,
      attachmentIds: [attachment.filePath],
      imagePaths: [attachment.filePath],
      sendMessage: harness.api.sendMessage,
      onError,
    })
    await vi.advanceTimersByTimeAsync(15_000)

    expect(ok).toBe(false)
    expect(onError).toHaveBeenCalledOnce()
    expect(getChatDraft(nodeId)).toBe('  原文 @[图片 1]  ')
    expect(getChatAttachments(nodeId)).toEqual([attachment])
    expect(getNodeChatState(nodeId).echoes).toEqual([])
  })

  it('keeps new image-only input intact and recovers the exact failed draft on request', async () => {
    const nodeId = 'n-new-image'
    const original = { filePath: '/tmp/as-test/old.png', name: 'old.png' }
    const newImage = { filePath: '/tmp/as-test/new.png', name: 'new.png' }
    const response = Promise.withResolvers<MessageDeliveryResult[]>()
    harness.api.sendMessage.mockReturnValueOnce(response.promise)
    setChatDraft(nodeId, '  保留 @[图片 1]  ')
    addChatAttachment(nodeId, original)
    const pending = submitChatDraft({
      taskId: 'task-1',
      nodeId,
      attachmentIds: [original.filePath],
      imagePaths: [original.filePath],
      sendMessage: harness.api.sendMessage,
    })
    addChatAttachment(nodeId, newImage)
    response.resolve([{ node_id: nodeId, name: 'worker', delivery: 'failed' }])
    await expect(pending).resolves.toBe(false)

    const [failed] = getNodeChatState(nodeId).composer.failedDrafts
    expect(failed).toMatchObject({ draft: { text: '  保留 @[图片 1]  ', attachments: [original] } })
    expect(harness.api.sendMessage).toHaveBeenCalledWith({
      task_id: 'task-1',
      from_node_id: null,
      targets: [nodeId],
      body: '保留 [图片 1]\n\n图片 1: /tmp/as-test/old.png',
      kind: 'user',
      auto_start: true,
    })
    restoreFailedChatDraft(nodeId, failed!.id)
    expect(getChatDraft(nodeId)).toBe('')
    expect(getChatAttachments(nodeId)).toEqual([newImage])
    removeChatAttachment(nodeId, newImage.filePath)
    restoreFailedChatDraft(nodeId, failed!.id)
    expect(getChatDraft(nodeId)).toBe('  保留 @[图片 1]  ')
    expect(getChatAttachments(nodeId)).toEqual([original])
    expect(getNodeChatState(nodeId).composer.failedDrafts).toEqual([])
  })

  it.each([
    ['empty', '未收到该节点的投递结果，请检查终端'],
    ['other target', '未收到该节点的投递结果，请检查终端'],
    ['rejected', '请求失败，未确认送达，请检查终端'],
  ])('restores an unconfirmed draft when the result is %s', async (outcome, message) => {
    const nodeId = `n-${outcome}`
    const onError = vi.fn()
    setChatDraft(nodeId, 'unconfirmed')
    harness.api.sendMessage.mockResolvedValueOnce(
      outcome === 'other target' ? delivered('other') : []
    )
    if (outcome === 'rejected') {
      harness.api.sendMessage.mockReset().mockRejectedValueOnce(new Error('disconnected'))
    }
    await expect(
      submitChatDraft({
        taskId: 'task',
        nodeId,
        attachmentIds: [],
        imagePaths: [],
        sendMessage: harness.api.sendMessage,
        onError,
      })
    ).resolves.toBe(false)
    expect(onError).toHaveBeenCalledWith(message)
    expect(getChatDraft(nodeId)).toBe('unconfirmed')
    expect(getNodeChatState(nodeId).echoes).toEqual([])
  })

  it.each([
    ['still_busy', '节点仍在工作，消息已排队'],
    ['interaction_blocked', '消息已排队，等待节点处理'],
  ])('keeps %s queued and sends no duplicate', async (reason, message) => {
    const nodeId = `n-queued-${reason}`
    const onQueued = vi.fn()
    const onError = vi.fn()
    setChatDraft(nodeId, 'queued prompt')
    harness.api.sendMessage.mockResolvedValueOnce([
      { node_id: nodeId, name: 'worker', delivery: 'queued', reason },
    ])

    await expect(
      submitChatDraft({
        taskId: 'task',
        nodeId,
        attachmentIds: [],
        imagePaths: [],
        sendMessage: harness.api.sendMessage,
        onQueued,
        onError,
      })
    ).resolves.toBe(true)
    setChatDraft(nodeId, 'follow-up draft')
    await vi.advanceTimersByTimeAsync(45_000)
    expect(onQueued).toHaveBeenCalledWith(message)
    expect(onError).not.toHaveBeenCalled()
    expect(getChatDraft(nodeId)).toBe('follow-up draft')
    expect(getNodeChatState(nodeId).echoes).toEqual([
      expect.objectContaining({ status: 'queued', text: 'queued prompt' }),
    ])
    expect(harness.api.sendMessage).toHaveBeenCalledOnce()
  })

  it('makes a pasted but unsubmitted draft manually recoverable without re-sending it', async () => {
    const nodeId = 'n-half-pasted'
    const onError = vi.fn()
    const onQueued = vi.fn()
    setChatDraft(nodeId, 'already pasted')
    harness.api.sendMessage.mockResolvedValueOnce([
      { node_id: nodeId, name: 'worker', delivery: 'failed', reason: 'pasted_before_blocker' },
    ])

    await expect(
      submitChatDraft({
        taskId: 'task',
        nodeId,
        attachmentIds: [],
        imagePaths: [],
        sendMessage: harness.api.sendMessage,
        onError,
        onQueued,
      })
    ).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(onError).toHaveBeenCalledWith('已贴未提交，请检查终端')
    expect(onQueued).not.toHaveBeenCalled()
    expect(getChatDraft(nodeId)).toBe('')
    expect(getNodeChatState(nodeId).echoes).toEqual([])
    const [failed] = getNodeChatState(nodeId).composer.failedDrafts
    restoreFailedChatDraft(nodeId, failed!.id)
    expect(getChatDraft(nodeId)).toBe('already pasted')
    expect(harness.api.sendMessage).toHaveBeenCalledOnce()
  })

  it('keeps the latest same-window draft if durable storage is unavailable and clears immediately', () => {
    setChatDraft('node-b', 'h')
    setChatDraft('node-b', 'he')
    setChatDraft('node-b', 'hel')
    expect(harness.sessionStorage.setItem).toHaveBeenCalledTimes(3)
    const key = 'agent-studio:chat-draft-fallback:node-b'
    expect(JSON.parse(harness.storage.get(key)!)).toEqual({ text: 'hel', updatedAt: Date.now() })

    setChatDraft('node-b', '')
    expect(harness.sessionStorage.removeItem).toHaveBeenCalledWith(key)
    expect(harness.storage.has(key)).toBe(false)
  })

  it('never toggles textarea disabled across normal send and wake status transitions', () => {
    const transitions: NodeStatus[] = [
      'idle',
      'running',
      'idle',
      'stopped',
      'starting',
      'running',
      'exited',
      'starting',
      'running',
    ]
    for (const status of transitions) {
      const gate = resolveComposerGate({
        status,
        sessionIssue: null,
        interactionPending: false,
      })
      expect(gate.canCompose).toBe(true)
      expect(gate.disabled).toBe(false)
    }
  })

  it('keeps matched item ids and leaves a follow-up with the same text visible', () => {
    const now = Date.now()
    const first = reconcileChatEchoes(
      [{ local_id: 'local-1', text: 'ping', sent_at: now, status: 'sending' }],
      [userItem('u1', 1, 'ping', now + 50)],
      new Set(),
      now + 100
    )
    expect(first.echoes).toEqual([])

    const second = reconcileChatEchoes(
      [{ local_id: 'local-2', text: 'ping', sent_at: now + 150, status: 'sending' }],
      [userItem('u1', 1, 'ping', now + 50)],
      first.matchedItemIds,
      now + 200
    )
    expect(second.matchedItemIds).toBe(first.matchedItemIds)
    expect(second.echoes.map((echo) => echo.local_id)).toEqual(['local-2'])
  })
})
