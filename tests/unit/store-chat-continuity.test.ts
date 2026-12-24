import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatTimelineService } from '../../src/kernel/chat-timeline.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import type {
  ChatHistoryPage,
  ChatSubscribeResult,
  ChatTimelineItem,
} from '../../src/shared/chat-types.ts'
import type { MessageDeliveryResult, StudioEvent } from '../../src/shared/types.ts'

const harness = vi.hoisted(() => ({
  listeners: new Set<(event: StudioEvent) => void>(),
  reconnect: new Set<() => void>(),
  api: {
    subscribeChat: vi.fn<(nodeId: string) => Promise<ChatSubscribeResult>>(),
    unsubscribeChat: vi.fn(async (_nodeId: string) => ({ ok: true })),
    getChatHistory:
      vi.fn<(nodeId: string, seq: number, limit: number) => Promise<ChatHistoryPage>>(),
    releaseClipboardImage: vi.fn(async (_input: { filePath: string }) => true),
    onEvent: (listener: (event: StudioEvent) => void) => {
      harness.listeners.add(listener)
      return () => harness.listeners.delete(listener)
    },
  },
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))
vi.mock('../../src/renderer/src/bridge/runtime.ts', () => ({
  onKernelReconnect: (listener: () => void) => {
    harness.reconnect.add(listener)
    return () => harness.reconnect.delete(listener)
  },
}))

import {
  readChatDisclosure,
  writeChatDisclosure,
} from '../../src/renderer/src/components/chat/chat-disclosure.ts'
import {
  acquireChatSubscription,
  addChatAttachment,
  enqueueChatEcho,
  forgetChatNode,
  getNodeChatState,
  loadEarlierChat,
  releaseChatSubscription,
  saveFailedChatDraft,
  setChatDraft,
} from '../../src/renderer/src/store-chat.ts'

const emit = (event: StudioEvent) => {
  for (const listener of harness.listeners) listener(event)
}
const reconnect = () => {
  for (const listener of harness.reconnect) listener()
}
const flush = async () => {
  for (let step = 0; step < 8; step += 1) await Promise.resolve()
}

const openNodes = new Set<string>()
const acquire = async (nodeId: string) => {
  openNodes.add(nodeId)
  acquireChatSubscription(nodeId)
  await flush()
}
const release = (nodeId: string) => {
  openNodes.delete(nodeId)
  releaseChatSubscription(nodeId)
}

const kernelCleanups: Array<() => Promise<void>> = []

beforeEach(() => vi.resetAllMocks())
afterEach(async () => {
  vi.useRealTimers()
  for (const nodeId of [...openNodes]) release(nodeId)
  for (const cleanup of kernelCleanups.splice(0)) await cleanup()
  vi.unstubAllGlobals()
})

const item = (seq: number, text = `message ${seq}`, id = `message-${seq}`): ChatTimelineItem => ({
  seq,
  id,
  text,
  created_at: Date.now(),
  kind: 'user',
  segment_id: 'segment',
})
const page = (nodeId: string, items: ChatTimelineItem[], hasMore = false): ChatHistoryPage => ({
  node_id: nodeId,
  items,
  oldest_seq: items[0]?.seq ?? null,
  has_more: hasMore,
})
const subscription = (
  nodeId: string,
  items: ChatTimelineItem[],
  hasMore = false
): ChatSubscribeResult => ({
  node_id: nodeId,
  page: page(nodeId, items, hasMore),
  capability: 'jsonl',
  segments: [],
})
const delta = (nodeId: string, ...items: ChatTimelineItem[]): StudioEvent => ({
  type: 'chat_delta',
  node_id: nodeId,
  task_id: 'task',
  items,
})

const bindTimeline = (rootDir: string, db: StudioDb) => {
  const configDir = join(rootDir, 'fixture-config')
  db.upsertPreset({
    id: 'test-claude',
    base_preset_id: 'claude',
    display_name: 'Test Claude',
    command: 'echo',
    env: { HOME: rootDir, CLAUDE_CONFIG_DIR: configDir },
  })
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'Fixture', root_dir: rootDir })
  const sessionId = '11111111-2222-4333-8444-555555555555'
  const now = Date.now()
  const task = {
    id: 'task',
    project_id: project.id,
    root_node_id: 'root',
    name: 'Fixture',
    created_at: now,
    updated_at: now,
  }
  const root = {
    id: task.root_node_id,
    task_id: task.id,
    parent_id: null,
    name: 'Fixture',
    role: 'worker' as const,
    emoji: null,
    preset_id: 'test-claude',
    model: null,
    mode: 'default' as const,
    startup_command: null,
    cwd: rootDir,
    status: 'stopped' as const,
    session_id: sessionId,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(task, root, 'fixture-token')
  const file = join(
    configDir,
    'projects',
    root.cwd.replace(/[^a-zA-Z0-9]/g, '-'),
    `${sessionId}.jsonl`
  )
  mkdirSync(dirname(file), { recursive: true })
  const timeline = new ChatTimelineService(service, emit)
  harness.api.subscribeChat.mockImplementation((nodeId) => timeline.subscribe(nodeId))
  harness.api.unsubscribeChat.mockImplementation((nodeId) => timeline.unsubscribe(nodeId))
  harness.api.getChatHistory.mockImplementation((...args) => timeline.history(...args))
  kernelCleanups.push(async () => {
    timeline.dispose()
    try {
      await pty.stopAll()
    } finally {
      db.close()
      rmSync(rootDir, { recursive: true, force: true })
    }
  })
  return { nodeId: root.id, file }
}

const transcript = (start: number, count: number, padding: number) =>
  Array.from({ length: count }, (_, index) => {
    const number = start + index
    return `${JSON.stringify({
      type: 'user',
      uuid: `user-${number}`,
      timestamp: new Date(Date.now() + number).toISOString(),
      message: { role: 'user', content: `message ${number} ${'x'.repeat(padding)}` },
    })}\n`
  }).join('')

describe('Chat subscription continuity', () => {
  it.each([
    [7, 51, 0],
    [100, 60, 21_000],
  ])('rebuilds contiguous history after leaving %i records and appending %i', async (start, added, padding) => {
    vi.useFakeTimers()
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-chat-continuity-'))
    const db = new StudioDb(':memory:')
    const { nodeId, file } = bindTimeline(rootDir, db)
    writeFileSync(file, transcript(1, start, padding))
    await acquire(nodeId)
    if (start > 50) await loadEarlierChat(nodeId)
    release(nodeId)
    appendFileSync(file, transcript(start + 1, added, padding))
    await acquire(nodeId)
    for (let requests = 0; requests < 8 && getNodeChatState(nodeId).hasMore; requests += 1) {
      await loadEarlierChat(nodeId)
    }
    const { items, hasMore } = getNodeChatState(nodeId)
    expect(items.map((entry) => Number(entry.text.split(' ')[1]))).toEqual(
      Array.from({ length: start + added }, (_, index) => index + 1)
    )
    expect(new Set(items.map((entry) => entry.id)).size).toBe(start + added)
    expect(items.every((entry, index) => index === 0 || entry.seq > items[index - 1]!.seq)).toBe(
      true
    )
    expect(hasMore).toBe(false)
  })

  it('releases 50 histories of 100 records while retaining drafts and pending echoes', async () => {
    harness.api.subscribeChat.mockImplementation(async (id) =>
      subscription(
        id,
        Array.from({ length: 50 }, (_, i) => item(i + 51, 'x'.repeat(1024))),
        true
      )
    )
    harness.api.getChatHistory.mockImplementation(async (id) =>
      page(
        id,
        Array.from({ length: 50 }, (_, i) => item(i + 1, 'x'.repeat(1024)))
      )
    )
    const nodeIds = Array.from({ length: 50 }, (_, i) => `n-memory-${i}`)
    for (const id of nodeIds) {
      await acquire(id)
      await loadEarlierChat(id)
      expect(getNodeChatState(id).items).toHaveLength(100)
      if (id === nodeIds[0]) {
        setChatDraft(id, 'unsent')
        addChatAttachment(id, { filePath: '/tmp/current.png', name: 'current.png' })
        saveFailedChatDraft(id, { text: 'recoverable', attachments: [] }, 'failed')
        enqueueChatEcho(id, 'sent, waiting for transcript')
        writeChatDisclosure(id, 'tool-1', true)
      }
      release(id)
    }
    expect(nodeIds.reduce((total, id) => total + getNodeChatState(id).items.length, 0)).toBe(0)
    expect(harness.api.unsubscribeChat).toHaveBeenCalledTimes(50)
    expect(readChatDisclosure(nodeIds[0]!, 'tool-1')).toBe(true)
    expect(getNodeChatState(nodeIds[0]!)).toMatchObject({
      composer: {
        draft: { text: 'unsent', attachments: [{ name: 'current.png' }] },
        failedDrafts: [{ draft: { text: 'recoverable' } }],
      },
      echoes: [{ text: 'sent, waiting for transcript' }],
    })
  })

  it('keeps only current subscription updates and ignores old history and subscribe results', async () => {
    const nodeId = 'n-ordered'
    const oldPage = Promise.withResolvers<ChatHistoryPage>()
    const previous = Promise.withResolvers<ChatSubscribeResult>()
    const current = Promise.withResolvers<ChatSubscribeResult>()
    harness.api.subscribeChat
      .mockResolvedValueOnce(subscription(nodeId, [item(200)], true))
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(current.promise)
    harness.api.getChatHistory.mockReturnValueOnce(oldPage.promise)
    await acquire(nodeId)
    const history = loadEarlierChat(nodeId)
    reconnect()
    release(nodeId)
    await acquire(nodeId)
    const live = item(2, 'live edit')
    emit(delta(nodeId, live, item(3)))
    current.resolve(subscription(nodeId, [item(1), item(2, 'older snapshot')], true))
    await flush()
    oldPage.resolve(page(nodeId, [item(199)]))
    previous.resolve(subscription(nodeId, [item(201)]))
    await history
    await flush()

    expect(getNodeChatState(nodeId)).toMatchObject({
      items: [item(1), live, item(3)].map(({ created_at: _createdAt, ...entry }) => entry),
      hasMore: true,
      oldestSeq: 1,
      loadingMore: false,
    })
    expect(harness.api.unsubscribeChat).toHaveBeenCalledTimes(1)
  })

  it('matches a pending prompt after the kernel resets sequence numbers on reconnect', async () => {
    const nodeId = 'n-restarted'
    harness.api.subscribeChat
      .mockResolvedValueOnce(subscription(nodeId, [item(900)]))
      .mockResolvedValueOnce(subscription(nodeId, [item(1, '待同步')]))
    await acquire(nodeId)
    enqueueChatEcho(nodeId, '待同步')
    reconnect()
    await flush()

    expect(getNodeChatState(nodeId).items.map((entry) => entry.seq)).toEqual([1])
    expect(getNodeChatState(nodeId).echoes).toEqual([])
  })

  it('reuses the stable anchor when a same-kernel reconnect replays an identical earlier prompt', async () => {
    const nodeId = 'n-same-kernel'
    const older = item(10, '继续', 'previous')
    const anchor = item(11)
    harness.api.subscribeChat
      .mockResolvedValueOnce(subscription(nodeId, [older, anchor]))
      .mockResolvedValueOnce(subscription(nodeId, [older, anchor]))
    await acquire(nodeId)
    enqueueChatEcho(nodeId, '继续')
    reconnect()
    await flush()

    expect(getNodeChatState(nodeId).echoes).toHaveLength(1)
    emit(delta(nodeId, item(12, '继续', 'next')))
    expect(getNodeChatState(nodeId).echoes).toEqual([])
    expect(getNodeChatState(nodeId).items.map(({ id }) => id)).toEqual([
      older.id,
      anchor.id,
      'next',
    ])
  })

  it('removes a deleted node’s draft, images and disclosures without reviving a late subscription', async () => {
    vi.useFakeTimers()
    const storage = new Map<string, string>()
    vi.stubGlobal('window', {
      sessionStorage: {
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
        getItem: (key: string) => storage.get(key) ?? null,
      },
    })
    const nodeId = 'n-deleted'
    const response = Promise.withResolvers<ChatSubscribeResult>()
    harness.api.subscribeChat.mockReturnValueOnce(response.promise)
    await acquire(nodeId)
    setChatDraft(nodeId, 'local draft')
    addChatAttachment(nodeId, { filePath: '/tmp/edit.png', name: 'edit.png' })
    saveFailedChatDraft(
      nodeId,
      {
        text: 'failed draft',
        attachments: [{ filePath: '/tmp/failed.png', name: 'failed.png' }],
      },
      'failed'
    )
    writeChatDisclosure(nodeId, 'tool-1', true)
    expect(JSON.parse(storage.get(`agent-studio:chat-draft-fallback:${nodeId}`)!)).toMatchObject({
      text: 'local draft',
    })

    forgetChatNode(nodeId)
    response.resolve(subscription(nodeId, [item(1)]))
    await flush()
    await vi.advanceTimersByTimeAsync(200)
    expect(storage.size).toBe(0)
    expect(readChatDisclosure(nodeId, 'tool-1')).toBeUndefined()
    expect(getNodeChatState(nodeId)).toMatchObject({
      items: [],
      composer: { draft: { text: '', attachments: [] }, failedDrafts: [] },
    })
    expect(harness.api.releaseClipboardImage.mock.calls).toEqual([
      [{ filePath: '/tmp/edit.png' }],
      [{ filePath: '/tmp/failed.png' }],
    ])
  })

  it('does not recover a delayed failed send after the deleted node’s view reads its cleared state', async () => {
    const nodeId = 'n-deleted-send'
    setChatDraft(nodeId, 'outgoing draft')
    const response = Promise.withResolvers<MessageDeliveryResult[]>()
    const send = submitChatDraft({
      taskId: 'task',
      nodeId,
      attachmentIds: [],
      imagePaths: [],
      sendMessage: () => response.promise,
    })
    forgetChatNode(nodeId)
    expect(getNodeChatState(nodeId).composer.draft.text).toBe('')
    response.resolve([{ node_id: nodeId, name: 'deleted', delivery: 'failed' }])
    await expect(send).resolves.toBe(false)
    expect(getNodeChatState(nodeId).composer.failedDrafts).toEqual([])
  })
})
