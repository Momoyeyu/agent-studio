import { useSyncExternalStore } from 'react'
import type {
  ChatCapability,
  ChatSessionSegment,
  ChatSubscribeResult,
  ChatTimelineItem,
} from '../../shared/chat-types.ts'
import { api } from './api.ts'
import { onKernelReconnect } from './bridge/runtime.ts'
import {
  readStoredDraft,
  scheduleDraftPersist,
  syncChatDraftPresence,
  syncStoredChatDrafts,
} from './chat-draft-storage.ts'
import { mergeChatItems, mergeChatSegments } from './chat-merge.ts'
import { type LocalChatEcho, reconcileChatEchoes } from './components/chat/chat-echo.ts'
import { usesLiveFallbackScreen } from './components/chat/chat-fallback-screen.ts'
import { removeImageRefAndRenumber } from './components/chat/chat-image-refs.ts'

export interface ChatAttachment {
  filePath: string
  relativePath?: string
  name: string
}

export interface ChatDraftSnapshot {
  text: string
  attachments: ChatAttachment[]
}

interface FailedChatDraft {
  id: string
  draft: ChatDraftSnapshot
  message: string
}

interface ChatComposerState {
  draft: ChatDraftSnapshot
  failedDrafts: FailedChatDraft[]
}

interface NodeChatState {
  capability: ChatCapability
  reason?: string
  loading: boolean
  segments: ChatSessionSegment[]
  items: ChatTimelineItem[]
  fallbackScreen: string | null
  hasMore: boolean
  oldestSeq: number | null
  loadingMore: boolean
  echoes: LocalChatEcho[]
  matchedItemIds: ReadonlySet<string>
  composer: ChatComposerState
}

const EMPTY_MATCHED_IDS: ReadonlySet<string> = new Set()

const EMPTY_STATE: NodeChatState = {
  capability: 'waiting',
  loading: false,
  segments: [],
  items: [],
  fallbackScreen: null,
  hasMore: false,
  oldestSeq: null,
  loadingMore: false,
  echoes: [],
  matchedItemIds: EMPTY_MATCHED_IDS,
  composer: { draft: { text: '', attachments: [] }, failedDrafts: [] },
}

let byNode: Record<string, NodeChatState> = {}
const listeners = new Set<() => void>()
const refCounts = new Map<string, number>()
let unsubscribeEvents: (() => void) | null = null
let unsubscribeReconnect: (() => void) | null = null

const emit = (next: Record<string, NodeChatState>) => {
  if (next === byNode) return
  byNode = next
  for (const listener of listeners) listener()
}

export const getNodeChatState = (nodeId: string): NodeChatState => {
  const current = byNode[nodeId]
  if (current) return current
  const text = readStoredDraft(nodeId)
  const composer = text
    ? { ...EMPTY_STATE.composer, draft: { text, attachments: [] } }
    : EMPTY_STATE.composer
  const initial = { ...EMPTY_STATE, composer }
  byNode[nodeId] = initial
  return initial
}

const patchNode = (nodeId: string, patch: Partial<NodeChatState>) => {
  const current = getNodeChatState(nodeId)
  const keys = Object.keys(patch) as Array<keyof NodeChatState>
  if (keys.every((key) => Object.is(current[key], patch[key]))) return
  emit({ ...byNode, [nodeId]: { ...current, ...patch } })
}

export { mergeChatItems, mergeChatSegments } from './chat-merge.ts'

const applyItems = (
  nodeId: string,
  items: ChatTimelineItem[],
  segments?: ChatSessionSegment[],
  page?: { has_more: boolean; oldest_seq: number | null },
  fallbackScreen?: string
) => {
  const state = getNodeChatState(nodeId)
  const mergedItems = mergeChatItems(state.items, items)
  const mergedSegments = mergeChatSegments(state.segments, segments)
  const { echoes, matchedItemIds } = reconcileChatEchoes(
    state.echoes,
    mergedItems,
    state.matchedItemIds,
    Date.now()
  )
  patchNode(nodeId, {
    items: mergedItems,
    segments: mergedSegments,
    echoes,
    matchedItemIds,
    ...(page ? { hasMore: page.has_more, oldestSeq: page.oldest_seq } : {}),
    ...(fallbackScreen !== undefined ? { fallbackScreen } : {}),
  })
}

const handleChatEvent = (event: { type: string; node_id?: string } & Record<string, unknown>) => {
  const nodeId = typeof event.node_id === 'string' ? event.node_id : null
  if (!nodeId || !refCounts.has(nodeId)) return
  if (event.type === 'chat_delta') {
    const items = Array.isArray(event.items) ? (event.items as ChatTimelineItem[]) : []
    const segments = Array.isArray(event.segments)
      ? (event.segments as ChatSessionSegment[])
      : undefined
    const fallbackScreen =
      typeof event.fallback_screen === 'string' &&
      usesLiveFallbackScreen(getNodeChatState(nodeId).capability)
        ? event.fallback_screen
        : undefined
    applyItems(nodeId, items, segments, undefined, fallbackScreen)
  } else if (event.type === 'chat_reset') {
    const segment = event.segment as ChatSessionSegment | undefined
    if (segment) {
      const state = getNodeChatState(nodeId)
      patchNode(nodeId, { segments: mergeChatSegments(state.segments, [segment]) })
    }
  }
}

const applySubscribeResult = (nodeId: string, result: ChatSubscribeResult) => {
  const current = getNodeChatState(nodeId)
  const page = result.page
  const existingOldest = current.oldestSeq
  const pageOldest = page?.oldest_seq ?? null
  const oldestSeq =
    existingOldest !== null && pageOldest !== null
      ? Math.min(existingOldest, pageOldest)
      : (existingOldest ?? pageOldest)
  const isFallback = result.capability === 'terminal_fallback'
  patchNode(nodeId, {
    capability: result.capability,
    reason: result.reason,
    loading: false,
    segments: mergeChatSegments(result.segments ?? [], current.segments),
    fallbackScreen: usesLiveFallbackScreen(result.capability)
      ? (result.fallback_screen ?? null)
      : null,
    ...(isFallback ? { echoes: [] } : {}),
  })
  if (page) {
    applyItems(nodeId, page.items ?? [], result.segments, {
      has_more: current.items.length > 0 ? current.hasMore || page.has_more : page.has_more,
      oldest_seq: oldestSeq,
    })
  }
}

export const acquireChatSubscription = (nodeId: string): void => {
  const count = (refCounts.get(nodeId) ?? 0) + 1
  refCounts.set(nodeId, count)
  if (!unsubscribeEvents) {
    unsubscribeEvents = api.onEvent((event) =>
      handleChatEvent(event as { type: string; node_id?: string } & Record<string, unknown>)
    )
  }
  if (!unsubscribeReconnect) {
    // Tauri direct-WS reconnect: re-subscribe active chats so deltas missed in the gap are caught up.
    unsubscribeReconnect = onKernelReconnect(() => {
      for (const id of refCounts.keys()) {
        if ((refCounts.get(id) ?? 0) <= 0) continue
        void api
          .subscribeChat(id)
          .then((result) => {
            // Released mid-flight: compensate like acquireChatSubscription so the kernel drops its watcher.
            if ((refCounts.get(id) ?? 0) === 0) {
              void api.unsubscribeChat(id).catch(() => undefined)
              return
            }
            applySubscribeResult(id, result)
          })
          .catch(() => undefined)
      }
    })
  }
  if (count > 1) return
  syncStoredChatDrafts()
  const composer = getNodeChatState(nodeId).composer
  if (hasComposerDraft(composer)) syncChatDraftPresence(nodeId, true)
  patchNode(nodeId, { loading: getNodeChatState(nodeId).items.length === 0 })
  api
    .subscribeChat(nodeId)
    .then((result) => {
      if ((refCounts.get(nodeId) ?? 0) === 0) {
        void api.unsubscribeChat(nodeId).catch(() => undefined)
        return
      }
      applySubscribeResult(nodeId, result)
    })
    .catch(() => {
      patchNode(nodeId, { loading: false, capability: 'unsupported', reason: '会话记录暂不可用' })
    })
}

export const releaseChatSubscription = (nodeId: string): void => {
  const count = (refCounts.get(nodeId) ?? 0) - 1
  if (count > 0) {
    refCounts.set(nodeId, count)
    return
  }
  refCounts.delete(nodeId)
  if (getNodeChatState(nodeId).fallbackScreen !== null) {
    patchNode(nodeId, { fallbackScreen: null })
  }
  void api.unsubscribeChat(nodeId).catch(() => undefined)
  if (refCounts.size === 0 && unsubscribeEvents) {
    unsubscribeEvents()
    unsubscribeEvents = null
  }
  if (refCounts.size === 0 && unsubscribeReconnect) {
    unsubscribeReconnect()
    unsubscribeReconnect = null
  }
}

export const loadEarlierChat = async (nodeId: string): Promise<void> => {
  const state = getNodeChatState(nodeId)
  if (state.loadingMore || !state.hasMore || state.oldestSeq === null) return
  patchNode(nodeId, { loadingMore: true })
  try {
    const page = await api.getChatHistory(nodeId, state.oldestSeq, 50)
    const latest = getNodeChatState(nodeId)
    const existingIds = new Set(latest.items.map((i) => i.id))
    const older = page.items.filter((item) => !existingIds.has(item.id))
    patchNode(nodeId, {
      items: [...older, ...latest.items],
      hasMore: page.has_more,
      oldestSeq: page.oldest_seq ?? latest.oldestSeq,
      loadingMore: false,
    })
  } catch {
    patchNode(nodeId, { loadingMore: false })
  }
}

export const enqueueChatEcho = (nodeId: string, text: string): string => {
  const state = getNodeChatState(nodeId)
  const localId = `local-${crypto.randomUUID()}`
  const echo: LocalChatEcho = {
    local_id: localId,
    text,
    sent_at: Date.now(),
    status: 'sending',
    afterSeq: state.items.at(-1)?.seq,
  }
  patchNode(nodeId, { echoes: [...state.echoes, echo] })
  return localId
}

export const settleChatEcho = (
  nodeId: string,
  localId: string | undefined,
  status?: 'queued' | 'pending_sync'
): void => {
  const { echoes, items, matchedItemIds } = getNodeChatState(nodeId)
  if (!localId || !echoes.some((echo) => echo.local_id === localId)) return
  const next = status
    ? echoes.map((echo) => (echo.local_id === localId ? { ...echo, status } : echo))
    : echoes.filter((echo) => echo.local_id !== localId)
  patchNode(nodeId, reconcileChatEchoes(next, items, matchedItemIds, Date.now()))
}

const hasComposerDraft = ({ draft, failedDrafts }: ChatComposerState): boolean =>
  Boolean(draft.text || draft.attachments.length || failedDrafts.length)

const updateChatComposer = (nodeId: string, composer: ChatComposerState): void => {
  const previousText = getChatDraft(nodeId)
  patchNode(nodeId, { composer })
  if (previousText !== composer.draft.text) {
    scheduleDraftPersist(nodeId, composer.draft.text, () => getChatDraft(nodeId))
  }
  syncChatDraftPresence(nodeId, hasComposerDraft(composer))
}

export const getChatDraftSnapshot = (nodeId: string): ChatDraftSnapshot =>
  getNodeChatState(nodeId).composer.draft

export const getChatDraft = (nodeId: string): string => getChatDraftSnapshot(nodeId).text

export const setChatDraftSnapshot = (nodeId: string, draft: ChatDraftSnapshot): void => {
  updateChatComposer(nodeId, { ...getNodeChatState(nodeId).composer, draft })
}

export const setChatDraft = (nodeId: string, text: string): void => {
  const draft = getChatDraftSnapshot(nodeId)
  if (draft.text === text) return
  setChatDraftSnapshot(nodeId, { ...draft, text })
}

export const getChatAttachments = (nodeId: string): ChatAttachment[] =>
  getChatDraftSnapshot(nodeId).attachments

export const addChatAttachment = (nodeId: string, attachment: ChatAttachment): void => {
  const draft = getChatDraftSnapshot(nodeId)
  if (draft.attachments.some((a) => a.filePath === attachment.filePath)) return
  setChatDraftSnapshot(nodeId, { ...draft, attachments: [...draft.attachments, attachment] })
}

export const removeChatAttachment = (nodeId: string, filePath: string): void => {
  const draft = getChatDraftSnapshot(nodeId)
  const index = draft.attachments.findIndex((attachment) => attachment.filePath === filePath)
  if (index < 0) return
  setChatDraftSnapshot(nodeId, {
    text: removeImageRefAndRenumber(draft.text, index + 1),
    attachments: draft.attachments.filter((a) => a.filePath !== filePath),
  })
  void api.releaseClipboardImage({ filePath }).catch(() => undefined)
}

export const saveFailedChatDraft = (
  nodeId: string,
  draft: ChatDraftSnapshot,
  message: string
): void => {
  const composer = getNodeChatState(nodeId).composer
  updateChatComposer(nodeId, {
    ...composer,
    failedDrafts: [...composer.failedDrafts, { id: crypto.randomUUID(), draft, message }],
  })
}

export const restoreFailedChatDraft = (nodeId: string, id: string): void => {
  const { draft, failedDrafts } = getNodeChatState(nodeId).composer
  if (draft.text || draft.attachments.length) return
  const failed = failedDrafts.find((failure) => failure.id === id)
  if (!failed) return
  updateChatComposer(nodeId, {
    draft: failed.draft,
    failedDrafts: failedDrafts.filter((failure) => failure !== failed),
  })
}

export const discardFailedChatDraft = (nodeId: string, id: string): void => {
  const composer = getNodeChatState(nodeId).composer
  const failed = composer.failedDrafts.find((failure) => failure.id === id)
  if (!failed) return
  updateChatComposer(nodeId, {
    ...composer,
    failedDrafts: composer.failedDrafts.filter((failure) => failure !== failed),
  })
  for (const { filePath } of failed.draft.attachments) {
    void api.releaseClipboardImage({ filePath }).catch(() => undefined)
  }
}

export const subscribeChatStore = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const subscribe = subscribeChatStore

export const useChatStore = (nodeId: string | null | undefined): NodeChatState =>
  useSyncExternalStore(subscribe, () => (nodeId ? getNodeChatState(nodeId) : EMPTY_STATE))

// Narrow selector: streaming timeline deltas never re-render the composer or its controlled textarea.
export const useChatComposerState = (nodeId: string): ChatComposerState =>
  useSyncExternalStore(subscribe, () => getNodeChatState(nodeId).composer)
