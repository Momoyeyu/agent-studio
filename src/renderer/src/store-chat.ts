import { useSyncExternalStore } from 'react'
import type {
  ChatCapability,
  ChatSessionSegment,
  ChatSubscribeResult,
  ChatTimelineItem,
} from '../../shared/chat-types.ts'
import { api } from './api.ts'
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
  matchedItemIds: Set<string>
  draft: string
  attachments: ChatAttachment[]
}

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
  matchedItemIds: new Set<string>(),
  draft: '',
  attachments: [],
}

let byNode: Record<string, NodeChatState> = {}
const listeners = new Set<() => void>()
const refCounts = new Map<string, number>()
let unsubscribeEvents: (() => void) | null = null
let echoTimer: ReturnType<typeof setInterval> | null = null

const emit = (next: Record<string, NodeChatState>) => {
  if (next === byNode) return
  byNode = next
  for (const listener of listeners) listener()
}

export const getNodeChatState = (nodeId: string): NodeChatState => byNode[nodeId] ?? EMPTY_STATE

const patchNode = (nodeId: string, patch: Partial<NodeChatState>) => {
  const current = getNodeChatState(nodeId)
  emit({ ...byNode, [nodeId]: { ...current, ...patch } })
}

export const mergeChatItems = (
  existing: readonly ChatTimelineItem[],
  incoming: readonly ChatTimelineItem[]
): ChatTimelineItem[] => {
  if (incoming.length === 0) return existing as ChatTimelineItem[]
  const map = new Map<string, ChatTimelineItem>()
  for (const item of existing) map.set(item.id, item)
  let changed = false
  for (const item of incoming) {
    const prev = map.get(item.id)
    if (prev !== item) changed = true
    map.set(item.id, item)
  }
  if (!changed) return existing as ChatTimelineItem[]
  return [...map.values()].sort((a, b) => a.seq - b.seq)
}

export const mergeChatSegments = (
  existing: readonly ChatSessionSegment[],
  incoming: readonly ChatSessionSegment[] | undefined
): ChatSessionSegment[] => {
  if (!incoming || incoming.length === 0) return existing as ChatSessionSegment[]
  const map = new Map(existing.map((s) => [s.id, s]))
  let changed = false
  for (const seg of incoming) {
    if (map.get(seg.id) !== seg) changed = true
    map.set(seg.id, seg)
  }
  if (!changed) return existing as ChatSessionSegment[]
  return [...map.values()].sort((a, b) => a.seq - b.seq)
}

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
  if (count > 1) return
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

const draftStorageKey = (nodeId: string) => `agent-studio:chat-draft:${nodeId}`

const readStoredDraft = (nodeId: string): string => {
  try {
    return window.sessionStorage.getItem(draftStorageKey(nodeId)) ?? ''
  } catch {
    return ''
  }
}

export const getChatDraft = (nodeId: string): string => {
  const cached = byNode[nodeId]
  if (cached) return cached.draft
  return readStoredDraft(nodeId)
}

export const setChatDraft = (nodeId: string, draft: string): void => {
  patchNode(nodeId, { draft })
  try {
    if (draft) {
      window.sessionStorage.setItem(draftStorageKey(nodeId), draft)
    } else {
      window.sessionStorage.removeItem(draftStorageKey(nodeId))
    }
  } catch {
    // sessionStorage may be unavailable; in-memory draft still works.
  }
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

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useChatStore = (nodeId: string | null | undefined) => {
  const all = useSyncExternalStore(subscribe, () => byNode)
  if (!nodeId) return EMPTY_STATE
  const state = all[nodeId]
  if (state) return state
  return { ...EMPTY_STATE, draft: readStoredDraft(nodeId) }
}
