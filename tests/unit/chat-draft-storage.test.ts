import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatSubscribeResult } from '../../src/shared/chat-types.ts'

const harness = vi.hoisted(() => {
  const storage = new Map<string, string>()
  const persistent = new Map<string, string>()
  const storageApi = (values: Map<string, string>) => ({
    get length() {
      return values.size
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, String(value))
    },
    removeItem: (key: string) => {
      values.delete(key)
    },
  })
  const api = {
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
    releaseClipboardImage: vi.fn(async () => true),
    syncChatDraft: vi.fn(async (_nodeId: string, _hasDraft: boolean) => ({ ok: true })),
    reconcileChatDrafts: vi.fn(async (_nodeIds: string[]) => ({ ok: true })),
  }
  return {
    api,
    storage,
    persistent,
    sessionStorage: storageApi(storage),
    localStorage: storageApi(persistent),
  }
})

vi.mock('../../src/renderer/src/api.ts', () => ({ api: harness.api }))

import { submitChatDraft } from '../../src/renderer/src/components/chat/composer-send.ts'
import { buildMentionSections } from '../../src/renderer/src/components/chat/mention-items.ts'
import {
  acquireChatSubscription,
  addChatAttachment,
  getChatDraft,
  getChatDraftSnapshot,
  releaseChatSubscription,
  removeChatAttachment,
  setChatDraft,
} from '../../src/renderer/src/store-chat.ts'

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

const stubStorage = () =>
  vi.stubGlobal('window', {
    sessionStorage: harness.sessionStorage,
    localStorage: harness.localStorage,
  })

describe('Chat draft presence sync (auto-sleep guard)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    stubStorage()
    harness.storage.clear()
    harness.persistent.clear()
    vi.clearAllMocks()
    harness.api.syncChatDraft.mockImplementation(async () => ({ ok: true }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('syncs boolean presence immediately on empty <-> non-empty transitions without per-keystroke IPC', async () => {
    const nodeId = 'n-transitions'
    setChatDraft(nodeId, 'h')
    expect(harness.api.syncChatDraft).toHaveBeenCalledTimes(1)
    expect(harness.api.syncChatDraft).toHaveBeenLastCalledWith(nodeId, true)
    expect(harness.persistent.has(`agent-studio:chat-draft:${nodeId}`)).toBe(true)

    setChatDraft(nodeId, 'he')
    setChatDraft(nodeId, 'hello world')
    await vi.advanceTimersByTimeAsync(250)
    expect(JSON.parse(harness.persistent.get(`agent-studio:chat-draft:${nodeId}`)!)).toMatchObject({
      text: 'hello world',
    })
    expect(harness.api.syncChatDraft).toHaveBeenCalledTimes(1)

    setChatDraft(nodeId, '')
    expect(harness.api.syncChatDraft).toHaveBeenCalledTimes(2)
    expect(harness.api.syncChatDraft).toHaveBeenLastCalledWith(nodeId, false)
    expect(harness.storage.has(`agent-studio:chat-draft:${nodeId}`)).toBe(false)
    expect(harness.persistent.has(`agent-studio:chat-draft:${nodeId}`)).toBe(false)

    for (const call of harness.api.syncChatDraft.mock.calls) {
      expect(call).toHaveLength(2)
      expect(typeof call[1]).toBe('boolean')
    }
  })

  it('serializes a rapid type-then-clear so the clear cannot be overtaken', async () => {
    const nodeId = 'n-order'
    let releaseFirst: (() => void) | undefined
    harness.api.syncChatDraft.mockImplementationOnce(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          releaseFirst = () => resolve({ ok: true })
        })
    )

    setChatDraft(nodeId, 'draft')
    setChatDraft(nodeId, '')
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([[nodeId, true]])

    releaseFirst?.()
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([
      [nodeId, true],
      [nodeId, false],
    ])
  })

  it('releases the guard on send and re-arms it when sending fails and restores the draft', async () => {
    const nodeId = 'n-send'
    setChatDraft(nodeId, 'please review')
    await flushMicrotasks()

    const ok = await submitChatDraft({
      taskId: 'task-1',
      nodeId,
      attachmentIds: [],
      imagePaths: [],
      sendMessage: async () => {
        throw new Error('offline')
      },
    })
    await flushMicrotasks()

    expect(ok).toBe(false)
    expect(getChatDraft(nodeId)).toBe('please review')
    expect(harness.api.syncChatDraft.mock.calls).toEqual([
      [nodeId, true],
      [nodeId, false],
      [nodeId, true],
    ])
  })

  it('re-announces sessionStorage drafts once when Chat mounts after a reload', async () => {
    harness.storage.set('agent-studio:chat-draft:n-restored', '52 chars of unsent draft')
    harness.storage.set('agent-studio:chat-draft:n-empty', '')
    harness.storage.set('unrelated-key', 'ignore me')

    acquireChatSubscription('n-opened')
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([['n-restored', true]])

    releaseChatSubscription('n-opened')
    acquireChatSubscription('n-restored')
    expect(getChatDraft('n-restored')).toBe('52 chars of unsent draft')
    expect(getChatDraft('n-opened')).toBe('')
    await flushMicrotasks()
    expect(harness.api.syncChatDraft).toHaveBeenCalledTimes(1)
    expect(getChatDraft('n-restored')).toBe('52 chars of unsent draft')
    releaseChatSubscription('n-restored')
  })

  it('guards an image-only draft until the last attachment is removed', async () => {
    const nodeId = 'n-image'
    const image = { filePath: '/tmp/diagram.png', name: 'diagram.png' }
    addChatAttachment(nodeId, image)
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([[nodeId, true]])

    setChatDraft(nodeId, 'caption')
    setChatDraft(nodeId, '')
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([[nodeId, true]])

    removeChatAttachment(nodeId, image.filePath)
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([
      [nodeId, true],
      [nodeId, false],
    ])
    expect(harness.api.releaseClipboardImage).toHaveBeenCalledWith({ filePath: image.filePath })
  })

  it('feeds stored attachments into the empty-query @ picker for the owning node only', () => {
    const image = { filePath: '/tmp/clip/my shot.png', name: 'my shot.png' }
    addChatAttachment('n-owner', image)

    const pickerSectionsFor = (nodeId: string) =>
      buildMentionSections('', {
        nodes: [],
        currentNodeId: nodeId,
        dirs: ['src'],
        files: ['src/App.tsx'],
        attachments: getChatDraftSnapshot(nodeId).attachments.map((a) => ({
          filePath: a.filePath,
          name: a.name,
        })),
      })

    expect(pickerSectionsFor('n-owner')).toEqual([
      {
        kind: 'image',
        title: '图片',
        items: [
          {
            kind: 'image',
            target: { kind: 'image', attachmentId: image.filePath, index: 1 },
            label: '图片 1',
            name: image.name,
            filePath: image.filePath,
            indices: [],
          },
        ],
      },
    ])
    expect(pickerSectionsFor('n-other')).toEqual([])

    removeChatAttachment('n-owner', image.filePath)
    expect(pickerSectionsFor('n-owner')).toEqual([])
  })

  it('retries presence sync on the next draft update after a transient IPC failure', async () => {
    const nodeId = 'n-retry'
    harness.api.syncChatDraft.mockRejectedValueOnce(new Error('kernel restarting'))

    setChatDraft(nodeId, 'a')
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([[nodeId, true]])

    setChatDraft(nodeId, 'ab')
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([
      [nodeId, true],
      [nodeId, true],
    ])
  })
})

describe('startup Chat draft reconciliation', () => {
  const loadStorageModule = async () => {
    vi.resetModules()
    return import('../../src/renderer/src/chat-draft-storage.ts')
  }

  beforeEach(() => {
    stubStorage()
    harness.storage.clear()
    harness.persistent.clear()
    vi.clearAllMocks()
    harness.api.syncChatDraft.mockImplementation(async () => ({ ok: true }))
    harness.api.reconcileChatDrafts.mockImplementation(async () => ({ ok: true }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends only non-empty sessionStorage draft node ids once and dedupes later per-node syncs', async () => {
    harness.storage.set('agent-studio:chat-draft:n-a', 'kept draft')
    harness.storage.set('agent-studio:chat-draft:n-empty', '')
    harness.storage.set('unrelated-key', 'ignore me')
    const { reconcileStoredChatDrafts, syncChatDraftPresence } = await loadStorageModule()

    await reconcileStoredChatDrafts()
    await reconcileStoredChatDrafts()
    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([[['n-a']]])

    syncChatDraftPresence('n-a', true)
    await flushMicrotasks()
    expect(harness.api.syncChatDraft).not.toHaveBeenCalled()
  })

  it('sends an empty list after a full app quit so leftover DB markers are cleared', async () => {
    const { reconcileStoredChatDrafts } = await loadStorageModule()
    await reconcileStoredChatDrafts()
    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([[[]]])
  })

  it('includes in-memory draft presence before storage is written, including pure images', async () => {
    const { reconcileStoredChatDrafts, syncChatDraftPresence } = await loadStorageModule()
    syncChatDraftPresence('n-early', true)
    await reconcileStoredChatDrafts()
    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([[['n-early']]])
  })

  it('skips reconciliation without calling IPC when sessionStorage throws', async () => {
    const { reconcileStoredChatDrafts } = await loadStorageModule()
    vi.stubGlobal('window', {
      localStorage: harness.localStorage,
      get sessionStorage(): Storage {
        throw new Error('storage disabled')
      },
    })

    await reconcileStoredChatDrafts()
    expect(harness.api.reconcileChatDrafts).not.toHaveBeenCalled()

    stubStorage()
    harness.storage.set('agent-studio:chat-draft:n-later', 'draft')
    await reconcileStoredChatDrafts()
    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([[['n-later']]])
  })

  it('allows retrying when the reconcile IPC fails', async () => {
    const { reconcileStoredChatDrafts } = await loadStorageModule()
    harness.api.reconcileChatDrafts.mockRejectedValueOnce(new Error('kernel restarting'))

    await reconcileStoredChatDrafts()
    await reconcileStoredChatDrafts()
    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([[[]], [[]]])
  })

  it('re-announces in-memory images and offline clears alongside readable storage on reconnect', async () => {
    const { reconcileStoredChatDrafts, syncChatDraftsAfterReconnect } = await loadStorageModule()
    const chat = await import('../../src/renderer/src/store-chat.ts')
    await reconcileStoredChatDrafts()
    chat.setChatDraft('n-cleared', 'draft that was removed')
    await flushMicrotasks()
    harness.api.syncChatDraft.mockRejectedValueOnce(new Error('offline'))
    chat.setChatDraft('n-cleared', '')
    await flushMicrotasks()
    harness.api.syncChatDraft.mockRejectedValueOnce(new Error('offline'))
    chat.addChatAttachment('n-image-only', { filePath: '/tmp/image.png', name: 'image.png' })
    await flushMicrotasks()
    harness.storage.set('agent-studio:chat-draft:n-restored', 'same window')
    harness.api.syncChatDraft.mockClear()

    syncChatDraftsAfterReconnect()
    await flushMicrotasks()

    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([
      [[]],
      [['n-restored', 'n-image-only']],
    ])
    expect(harness.api.syncChatDraft).not.toHaveBeenCalled()
    expect(chat.getChatDraft('n-restored')).toBe('same window')
    expect(chat.getChatAttachments('n-image-only')).toHaveLength(1)
  })

  it('orders a startup reconcile between an in-flight presence write and a newer clear', async () => {
    const { reconcileStoredChatDrafts, syncChatDraftPresence } = await loadStorageModule()
    const writing = Promise.withResolvers<{ ok: boolean }>()
    const reconciling = Promise.withResolvers<{ ok: boolean }>()
    harness.api.syncChatDraft.mockReturnValueOnce(writing.promise)
    harness.api.reconcileChatDrafts.mockReturnValueOnce(reconciling.promise)
    syncChatDraftPresence('n-before-ready', true)
    const pending = reconcileStoredChatDrafts()
    syncChatDraftPresence('n-before-ready', false)
    expect(harness.api.reconcileChatDrafts).not.toHaveBeenCalled()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([['n-before-ready', true]])

    writing.resolve({ ok: true })
    await flushMicrotasks()
    expect(harness.api.reconcileChatDrafts.mock.calls).toEqual([[['n-before-ready']]])
    expect(harness.api.syncChatDraft.mock.calls).toEqual([['n-before-ready', true]])

    reconciling.resolve({ ok: true })
    await pending
    await flushMicrotasks()
    expect(harness.api.syncChatDraft.mock.calls).toEqual([
      ['n-before-ready', true],
      ['n-before-ready', false],
    ])
  })
})
