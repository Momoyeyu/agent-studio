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
import {
  type LocalChatEcho,
  reconcileChatEchoes,
  refreshEchoStatuses,
} from './components/chat/chat-echo.ts'
import { usesLiveFallbackScreen } from './components/chat/chat-fallback-screen.ts'

export interface ChatAttachment {
  filePath: string
  relativePath?: string
  name: string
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
  echoItemKeys: ReadonlyMap<string, string>
  draft: string
  attachments: ChatAttachment[]
}

const EMPTY_MATCHED_IDS: ReadonlySet<string> = new Set()
const EMPTY_ECHO_ITEM_KEYS: ReadonlyMap<string, string> = new Map()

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
  echoItemKeys: EMPTY_ECHO_ITEM_KEYS,
  draft: '',
  attachments: [],
}

let byNode: Record<string, NodeChatState> = {}
const listeners = new Set<() => void>()
const refCounts = new Map<string, number>()
let unsubscribeEvents: (() => void) | null = null
let unsubscribeReconnect: (() => void) | null = null
let echoTimer: ReturnType<typeof setInterval> | null = null

const emit = (next: Record<string, NodeChatState>) => {
  if (next === byNode) return
  byNode = next
  for (const listener of listeners) listener()
}

export const getNodeChatState = (nodeId: string): NodeChatState => byNode[nodeId] ?? EMPTY_STATE

const patchNode = (nodeId: string, patch: Partial<NodeChatState>) => {
  const current = getNodeChatState(nodeId)
  const keys = Object.keys(patch) as Array<keyof NodeChatState>
  if (keys.every((key) => Object.is(current[key], patch[key]))) return
  emit({ ...byNode, [nodeId]: { ...current, ...patch } })
}

export { mergeChatItems, mergeChatSegments } from './chat-merge.ts'

const syncEchoTimer = () => {
  const hasSending = Object.values(byNode).some((s) => s.echoes.some((e) => e.status === 'sending'))
  if (hasSending && !echoTimer) {
    echoTimer = setInterval(() => {
      const now = Date.now()
      let next: Record<string, NodeChatState> | null = null
      for (const [nodeId, state] of Object.entries(byNode)) {
        if (state.echoes.length === 0) continue
        const updated = refreshEchoStatuses(state.echoes, now)
        if (updated.some((e, i) => e !== state.echoes[i])) {
          next ??= { ...byNode }
          next[nodeId] = { ...state, echoes: updated }
        }
      }
      if (next) emit(next)
      syncEchoTimer()
    }, 3_000)
  } else if (!hasSending && echoTimer) {
    clearInterval(echoTimer)
    echoTimer = null
  }
}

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
  const { echoes, matchedItemIds, matchedKeys } = reconcileChatEchoes(
    state.echoes,
    mergedItems,
    state.matchedItemIds,
    Date.now(),
    state.echoItemKeys
  )
  patchNode(nodeId, {
    items: mergedItems,
    segments: mergedSegments,
    echoes,
    matchedItemIds,
    echoItemKeys: matchedKeys,
    ...(page ? { hasMore: page.has_more, oldestSeq: page.oldest_seq } : {}),
    ...(fallbackScreen !== undefined ? { fallbackScreen } : {}),
  })
  syncEchoTimer()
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
  syncStoredChatDrafts(nodeId, getChatDraft(nodeId))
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
  const localId = `local-${crypto.randomUUID()}`
  const echo: LocalChatEcho = {
    local_id: localId,
    text,
    sent_at: Date.now(),
    status: 'sending',
  }
  const state = getNodeChatState(nodeId)
  patchNode(nodeId, { echoes: [...state.echoes, echo] })
  syncEchoTimer()
  return localId
}

export const getChatDraft = (nodeId: string): string => {
  const cached = byNode[nodeId]
  if (cached) return cached.draft
  return readStoredDraft(nodeId)
}

export const setChatDraft = (nodeId: string, draft: string): void => {
  patchNode(nodeId, { draft })
  scheduleDraftPersist(nodeId, draft, () => getChatDraft(nodeId))
  syncChatDraftPresence(nodeId, draft.length > 0)
}

export const getChatAttachments = (nodeId: string): ChatAttachment[] =>
  getNodeChatState(nodeId).attachments

export const addChatAttachment = (nodeId: string, attachment: ChatAttachment): void => {
  const current = getChatAttachments(nodeId)
  if (current.some((a) => a.filePath === attachment.filePath)) return
  patchNode(nodeId, { attachments: [...current, attachment] })
}

export const removeChatAttachment = (nodeId: string, filePath: string): void => {
  patchNode(nodeId, {
    attachments: getChatAttachments(nodeId).filter((a) => a.filePath !== filePath),
  })
  void api.releaseClipboardImage({ filePath }).catch(() => undefined)
}

export const clearChatAttachments = (nodeId: string): void => {
  patchNode(nodeId, { attachments: [] })
}

export const restoreChatAttachments = (
  nodeId: string,
  attachments: readonly ChatAttachment[]
): void => {
  const current = getChatAttachments(nodeId)
  const missing = attachments.filter((a) => !current.some((c) => c.filePath === a.filePath))
  if (missing.length === 0) return
  patchNode(nodeId, { attachments: [...missing, ...current] })
}

export const subscribeChatStore = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const subscribe = subscribeChatStore

export const useChatStore = (nodeId: string | null | undefined) => {
  const state = useSyncExternalStore(subscribe, () => (nodeId ? byNode[nodeId] : undefined))
  if (!nodeId) return EMPTY_STATE
  if (state) return state
  return { ...EMPTY_STATE, draft: readStoredDraft(nodeId) }
}

interface ComposerSnapshot {
  draft: string
  attachments: ChatAttachment[]
}

const EMPTY_COMPOSER_SNAPSHOT: ComposerSnapshot = { draft: '', attachments: [] }
const composerSnapshots = new Map<string, ComposerSnapshot>()

// Narrow selector: streaming timeline deltas never re-render the composer or its controlled textarea.
const getComposerSnapshot = (nodeId: string): ComposerSnapshot => {
  const state = byNode[nodeId]
  const prev = composerSnapshots.get(nodeId)
  if (!state && prev) return prev
  const draft = state ? state.draft : readStoredDraft(nodeId)
  const attachments = state ? state.attachments : EMPTY_COMPOSER_SNAPSHOT.attachments
  if (prev && prev.draft === draft && prev.attachments === attachments) return prev
  const next: ComposerSnapshot = { draft, attachments }
  composerSnapshots.set(nodeId, next)
  return next
}

export const useChatComposerState = (nodeId: string): ComposerSnapshot =>
  useSyncExternalStore(subscribe, () => getComposerSnapshot(nodeId))
