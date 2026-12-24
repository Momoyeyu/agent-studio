import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSubscribeResult } from '../../src/shared/chat-types.ts'
import type { MessageDeliveryResult } from '../../src/shared/types.ts'

const api = vi.hoisted(() => ({
  onEvent: vi.fn(() => () => undefined),
  subscribeChat: vi.fn(
    async (nodeId: string): Promise<ChatSubscribeResult> => ({
      node_id: nodeId,
      capability: 'jsonl',
      segments: [],
      page: { node_id: nodeId, items: [], has_more: false, oldest_seq: null },
    })
  ),
  unsubscribeChat: vi.fn(async () => ({ ok: true })),
  syncChatDraft: vi.fn(async (_id: string, _present: boolean) => ({ ok: true })),
  reconcileChatDrafts: vi.fn(async (_ids: string[]) => ({ ok: true })),
  releaseClipboardImage: vi.fn(async () => true),
  terminalInput: vi.fn(),
  sendMessage: vi.fn(),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api }))

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const START = Date.parse('2026-12-20T11:00:00Z')
const draftKey = (nodeId: string) => `agent-studio:chat-draft:${nodeId}`
const fallbackKey = (nodeId: string) => `agent-studio:chat-draft-fallback:${nodeId}`

const createStorage = () => {
  const entries = new Map<string, string>()
  return {
    entries,
    get length() {
      return entries.size
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      entries.set(key, value)
    }),
    removeItem: (key: string) => {
      entries.delete(key)
    },
  }
}

let localStorage: ReturnType<typeof createStorage>
let sessionStorage: ReturnType<typeof createStorage>
const openWindow = async (keepSession = false) => {
  if (!keepSession) sessionStorage = createStorage()
  vi.stubGlobal('window', { localStorage, sessionStorage })
  vi.resetModules()
  return {
    chat: await import('../../src/renderer/src/store-chat.ts'),
    drafts: await import('../../src/renderer/src/chat-draft-storage.ts'),
    send: (await import('../../src/renderer/src/components/chat/composer-send.ts')).submitChatDraft,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  vi.clearAllMocks()
  localStorage = createStorage()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('local Chat draft persistence', () => {
  it('restores the latest text and the sleep marker after a full relaunch without sending anything', async () => {
    const { chat } = await openWindow()
    const text = '  旧草稿，继续审阅\n逐行校对  '
    chat.setChatDraft('n-a', 'first edit')
    await vi.advanceTimersByTimeAsync(250)
    chat.setChatDraft('n-a', text)
    chat.setChatDraft('n-b', 'a separate draft')

    const fresh = await openWindow()
    await fresh.drafts.reconcileStoredChatDrafts()
    expect(fresh.chat.getChatDraft('n-a')).toBe(text)
    expect(fresh.chat.getChatDraft('n-b')).toBe('a separate draft')
    expect(fresh.chat.getChatDraft('n-other')).toBe('')
    expect(api.reconcileChatDrafts.mock.calls).toEqual([[['n-a', 'n-b']]])
    fresh.chat.acquireChatSubscription('n-a')
    await Promise.resolve()
    expect(fresh.chat.getChatDraft('n-a')).toBe(text)
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(api.terminalInput).not.toHaveBeenCalled()
    fresh.chat.releaseChatSubscription('n-a')
  })

  it('expires at seven days from the last edit even after repeated reloads', async () => {
    const { chat } = await openWindow()
    chat.setChatDraft('n-expiring', 'limited lifetime')
    await vi.advanceTimersByTimeAsync(250)
    const original = localStorage.entries.get(draftKey('n-expiring'))

    vi.setSystemTime(START + RETENTION_MS - 1)
    const beforeExpiry = await openWindow()
    await beforeExpiry.drafts.reconcileStoredChatDrafts()
    expect(beforeExpiry.chat.getChatDraft('n-expiring')).toBe('limited lifetime')
    expect(localStorage.entries.get(draftKey('n-expiring'))).toBe(original)

    vi.setSystemTime(START + RETENTION_MS)
    const expired = await openWindow()
    await expired.drafts.reconcileStoredChatDrafts()
    expect(expired.chat.getChatDraft('n-expiring')).toBe('')
    expect(localStorage.entries.has(draftKey('n-expiring'))).toBe(false)
    expect(api.reconcileChatDrafts).toHaveBeenLastCalledWith([])
  })

  it('migrates the old raw session draft once and gives it a fixed expiry', async () => {
    await openWindow()
    sessionStorage.entries.set(draftKey('n-legacy'), 'from the old window')
    const migration = await openWindow(true)
    await migration.drafts.reconcileStoredChatDrafts()
    expect(migration.chat.getChatDraft('n-legacy')).toBe('from the old window')
    expect(sessionStorage.entries.has(draftKey('n-legacy'))).toBe(false)

    vi.setSystemTime(START + RETENTION_MS - 1)
    const afterMigration = await openWindow()
    expect(afterMigration.chat.getChatDraft('n-legacy')).toBe('from the old window')
    vi.setSystemTime(START + RETENTION_MS)
    const expired = await openWindow()
    expect(expired.chat.getChatDraft('n-legacy')).toBe('')
  })

  it('ignores empty, malformed and invalid records during startup reconciliation', async () => {
    const invalid = {
      empty: '',
      broken: '{',
      emptyText: JSON.stringify({ text: '', updatedAt: START }),
      wrongText: JSON.stringify({ text: 42, updatedAt: START }),
      missingTimestamp: JSON.stringify({ text: 'no timestamp' }),
      futureTimestamp: JSON.stringify({ text: 'future', updatedAt: START + 1 }),
    }
    for (const [nodeId, record] of Object.entries(invalid)) {
      localStorage.entries.set(draftKey(nodeId), record)
    }
    localStorage.entries.set('unrelated-key', 'keep me')
    const { chat, drafts } = await openWindow()
    sessionStorage.entries.set(draftKey('broken'), 'obsolete session value')
    await drafts.reconcileStoredChatDrafts()
    for (const nodeId of Object.keys(invalid)) expect(chat.getChatDraft(nodeId)).toBe('')
    expect([...localStorage.entries]).toEqual([['unrelated-key', 'keep me']])
    expect(sessionStorage.entries.size).toBe(0)
    expect(api.reconcileChatDrafts).toHaveBeenLastCalledWith([])
  })

  it('clears persisted text on send, clear, and deletion before a fresh window can load it', async () => {
    const { chat, send } = await openWindow()
    for (const id of ['n-sent', 'n-cleared', 'n-deleted', 'n-kept']) {
      chat.setChatDraft(id, `draft for ${id}`)
    }
    sessionStorage.entries.set(draftKey('n-deleted'), 'old session text')
    chat.setChatDraft('n-cleared', '')
    chat.forgetChatNode('n-deleted')
    api.sendMessage.mockImplementationOnce(async () => {
      expect(localStorage.entries.has(draftKey('n-sent'))).toBe(false)
      return [{ node_id: 'n-sent', name: 'worker', delivery: 'delivered' }]
    })
    await expect(
      send({
        taskId: 'task',
        nodeId: 'n-sent',
        attachmentIds: [],
        imagePaths: [],
        sendMessage: api.sendMessage,
      })
    ).resolves.toBe(true)

    expect([...localStorage.entries.keys()]).toEqual([draftKey('n-kept')])
    expect(sessionStorage.entries.size).toBe(0)
    const opened = await openWindow()
    await opened.drafts.reconcileStoredChatDrafts()
    for (const id of ['n-sent', 'n-cleared', 'n-deleted']) {
      expect(opened.chat.getChatDraft(id)).toBe('')
    }
    expect(opened.chat.getChatDraft('n-kept')).toBe('draft for n-kept')
    expect(api.reconcileChatDrafts).toHaveBeenLastCalledWith(['n-kept'])
  })

  it('persists the text of a mixed draft and drops all attachment metadata across relaunch', async () => {
    const { chat } = await openWindow()
    const attachment = {
      name: 'attachment.png',
      filePath: '/tmp/fixture/attachment.png',
      relativePath: 'clipboard/attachment.png',
    }
    const text = '  review @[图片 1] in this paragraph  '
    chat.setChatDraft('n-mixed', text)
    chat.addChatAttachment('n-mixed', attachment)
    chat.addChatAttachment('n-only-image', attachment)
    expect(api.syncChatDraft.mock.calls).toEqual([
      ['n-mixed', true],
      ['n-only-image', true],
    ])
    expect([...localStorage.entries.keys()]).toEqual([draftKey('n-mixed')])
    expect(JSON.parse(localStorage.entries.get(draftKey('n-mixed'))!)).toEqual({
      text,
      updatedAt: START,
    })
    expect(sessionStorage.entries.size).toBe(0)

    const afterExit = await openWindow()
    await afterExit.drafts.reconcileStoredChatDrafts()
    expect(afterExit.chat.getChatDraftSnapshot('n-mixed')).toEqual({ text, attachments: [] })
    expect(afterExit.chat.getChatDraftSnapshot('n-only-image')).toEqual({
      text: '',
      attachments: [],
    })
    expect(api.reconcileChatDrafts).toHaveBeenLastCalledWith(['n-mixed'])
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(api.terminalInput).not.toHaveBeenCalled()
  })

  it('keeps newer draft text on disk when an older delivery fails in flight', async () => {
    const { chat, send } = await openWindow()
    chat.setChatDraft('n-failed', 'older draft')
    const response = Promise.withResolvers<MessageDeliveryResult[]>()
    const result = send({
      taskId: 'task',
      nodeId: 'n-failed',
      attachmentIds: [],
      imagePaths: [],
      sendMessage: () => response.promise,
    })
    chat.setChatDraft('n-failed', 'newer draft')
    response.resolve([{ node_id: 'n-failed', name: 'worker', delivery: 'failed' }])
    await expect(result).resolves.toBe(false)
    expect(chat.getNodeChatState('n-failed').composer.failedDrafts[0]?.draft.text).toBe(
      'older draft'
    )
    expect(chat.getChatDraft('n-failed')).toBe('newer draft')

    const opened = await openWindow()
    expect(opened.chat.getChatDraft('n-failed')).toBe('newer draft')
  })

  it('retains a same-window fallback on quota failure without extending its expiry during migration', async () => {
    const { chat } = await openWindow()
    chat.setChatDraft('n-quota', 'outdated text')
    vi.setSystemTime(START + 1)
    localStorage.setItem.mockImplementationOnce(() => {
      throw new Error('quota exceeded')
    })
    chat.setChatDraft('n-quota', 'new text when full')
    expect(localStorage.entries.has(draftKey('n-quota'))).toBe(false)
    expect(sessionStorage.entries.has(fallbackKey('n-quota'))).toBe(true)

    vi.setSystemTime(START + RETENTION_MS)
    const reopened = await openWindow(true)
    expect(reopened.chat.getChatDraft('n-quota')).toBe('new text when full')
    expect(JSON.parse(localStorage.entries.get(draftKey('n-quota'))!).updatedAt).toBe(START + 1)
    expect(sessionStorage.entries.size).toBe(0)

    vi.setSystemTime(START + 1 + RETENTION_MS)
    expect((await openWindow()).chat.getChatDraft('n-quota')).toBe('')
  })

  it('drops an expired disk-only marker on sync and reconnect while protecting an open image draft', async () => {
    const { chat, drafts } = await openWindow()
    localStorage.entries.set(
      draftKey('n-disk'),
      JSON.stringify({ text: 'until next week', updatedAt: START })
    )
    drafts.syncStoredChatDrafts()
    chat.addChatAttachment('n-open', { name: 'image.png', filePath: '/tmp/image.png' })
    expect(api.syncChatDraft.mock.calls).toEqual([
      ['n-disk', true],
      ['n-open', true],
    ])

    vi.setSystemTime(START + RETENTION_MS)
    drafts.syncStoredChatDrafts()
    await vi.advanceTimersByTimeAsync(0)
    expect(api.syncChatDraft).toHaveBeenLastCalledWith('n-disk', false)
    drafts.syncChatDraftsAfterReconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(api.reconcileChatDrafts).toHaveBeenLastCalledWith(['n-open'])
    expect(localStorage.entries.has(draftKey('n-disk'))).toBe(false)
  })
})
