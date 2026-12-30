import type {
  ChatDeltaEvent,
  ChatSessionSegment,
  ChatSubscribeResult,
  ChatTimelineItem,
} from '../../shared/chat-types.ts'
import { api } from './api.ts'
import { onKernelReconnect } from './bridge/runtime.ts'
import {
  forgetStoredChatDraft,
  persistChatDraft,
  syncChatDraftPresence,
  syncStoredChatDrafts,
} from './chat-draft-storage.ts'
import { mergeChatItems, mergeChatSegments } from './chat-merge.ts'
import {
  type ChatAttachment,
  type ChatComposerState,
  type ChatDraftSnapshot,
  EMPTY_CHAT_TIMELINE,
  getChatNodeIdentity,
  getNodeChatState,
  patchChatNode,
  removeChatNodeState,
} from './chat-store-state.ts'
import { clearChatDisclosures } from './components/chat/chat-disclosure.ts'
import {
  applyEchoSettlement,
  type ChatEchoSettlement,
  type LocalChatEcho,
  reconcileChatEchoes,
} from './components/chat/chat-echo.ts'
import { usesLiveFallbackScreen } from './components/chat/chat-fallback-screen.ts'

export type { ChatAttachment, ChatDraftSnapshot } from './chat-store-state.ts'
export {
  getNodeChatState,
  subscribeChatStore,
  useChatComposerState,
  useChatStore,
} from './chat-store-state.ts'

interface ChatSubscription {
  readers: number
  acceptsEvents: boolean
}

const subscriptions = new Map<string, ChatSubscription>()
const unsubscribing = new Map<string, Promise<unknown>>()
let unsubscribeEvents: (() => void) | null = null
let unsubscribeReconnect: (() => void) | null = null

export { mergeChatItems, mergeChatSegments } from './chat-merge.ts'

const applyItems = (
  nodeId: string,
  items: ChatTimelineItem[],
  segments?: ChatSessionSegment[],
  fallbackScreen?: string,
  history?: ChatDeltaEvent['history'],
  structured = false
) => {
  const state = getNodeChatState(nodeId)
  const mergedItems = mergeChatItems(state.items, items)
  const mergedSegments = mergeChatSegments(state.segments, segments)
  patchChatNode(nodeId, {
    items: mergedItems,
    segments: mergedSegments,
    ...(history && state.oldestSeq === null
      ? { hasMore: history.has_more, oldestSeq: history.oldest_seq }
      : {}),
    ...(!state.loading
      ? reconcileChatEchoes(state.echoes, mergedItems, state.matchedItemIds, Date.now())
      : {}),
    ...(fallbackScreen !== undefined ? { fallbackScreen } : {}),
    ...(structured
      ? { capability: 'jsonl' as const, reason: undefined, fallbackScreen: null }
      : {}),
  })
}

const handleChatEvent = (event: { type: string; node_id?: string } & Record<string, unknown>) => {
  const nodeId = typeof event.node_id === 'string' ? event.node_id : null
  if (!nodeId || !subscriptions.get(nodeId)?.acceptsEvents) return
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
    applyItems(
      nodeId,
      items,
      segments,
      fallbackScreen,
      event.history as ChatDeltaEvent['history'],
      event.capability === 'jsonl'
    )
  } else if (event.type === 'chat_reset') {
    const subscription = subscriptions.get(nodeId)
    // A return resumes an older native session; take the kernel's fresh view instead of merging.
    if (event.reason === 'return' && subscription) {
      void subscribeChat(nodeId, subscription.readers)
      return
    }
    const segment = event.segment as ChatSessionSegment | undefined
    if (segment) {
      const state = getNodeChatState(nodeId)
      patchChatNode(nodeId, { segments: mergeChatSegments(state.segments, [segment]) })
    }
  }
}

const applySubscribeResult = (nodeId: string, result: ChatSubscribeResult) => {
  const current = getNodeChatState(nodeId)
  const page = result.page
  const capability = current.capability === 'jsonl' ? current.capability : result.capability
  // The tail establishes the cursor. Updates received during its request take precedence by ID.
  const items = mergeChatItems(page?.items ?? [], current.items)
  patchChatNode(nodeId, {
    capability,
    reason: capability === 'jsonl' ? undefined : result.reason,
    loading: false,
    items,
    segments: mergeChatSegments(result.segments ?? [], current.segments),
    fallbackScreen: usesLiveFallbackScreen(capability)
      ? (current.fallbackScreen ?? result.fallback_screen ?? null)
      : null,
    hasMore: Boolean(page?.has_more || current.hasMore),
    oldestSeq: page?.oldest_seq ?? current.oldestSeq,
    ...reconcileChatEchoes(current.echoes, items, current.matchedItemIds, Date.now()),
  })
}

const unsubscribeChat = (nodeId: string) => {
  const request = api.unsubscribeChat(nodeId).catch(() => undefined)
  unsubscribing.set(nodeId, request)
  void request.finally(() => {
    if (unsubscribing.get(nodeId) === request) unsubscribing.delete(nodeId)
  })
}

const resetChatTimeline = (nodeId: string, loading = false) => {
  const { echoes } = getNodeChatState(nodeId)
  patchChatNode(nodeId, {
    ...EMPTY_CHAT_TIMELINE,
    reason: undefined,
    loading,
    // Sequence numbers are local to a subscription. Keep the stable item ID as the echo anchor.
    echoes: echoes.map((echo) =>
      echo.afterSeq === undefined ? echo : { ...echo, afterSeq: undefined }
    ),
  })
}

const subscribeChat = async (nodeId: string, readers: number) => {
  const subscription = { readers, acceptsEvents: false }
  subscriptions.set(nodeId, subscription)
  resetChatTimeline(nodeId, true)
  const closing = unsubscribing.get(nodeId)
  if (closing) await closing
  if (subscriptions.get(nodeId) !== subscription) return
  subscription.acceptsEvents = true
  try {
    const result = await api.subscribeChat(nodeId)
    if (subscriptions.get(nodeId) === subscription) applySubscribeResult(nodeId, result)
    else if (!subscriptions.has(nodeId)) unsubscribeChat(nodeId)
  } catch {
    if (subscriptions.get(nodeId) !== subscription) return
    subscription.acceptsEvents = false
    patchChatNode(nodeId, { loading: false, capability: 'unsupported', reason: '会话记录暂不可用' })
  }
}

export const acquireChatSubscription = (nodeId: string): void => {
  const subscription = subscriptions.get(nodeId)
  if (subscription) {
    subscription.readers += 1
    return
  }
  if (!unsubscribeEvents) {
    unsubscribeEvents = api.onEvent((event) =>
      handleChatEvent(event as { type: string; node_id?: string } & Record<string, unknown>)
    )
  }
  if (!unsubscribeReconnect) {
    unsubscribeReconnect = onKernelReconnect(() => {
      for (const [id, current] of [...subscriptions]) {
        void subscribeChat(id, current.readers)
      }
    })
  }
  syncStoredChatDrafts()
  const composer = getNodeChatState(nodeId).composer
  if (hasComposerDraft(composer)) syncChatDraftPresence(nodeId, true)
  void subscribeChat(nodeId, 1)
}

const closeChatSubscription = (nodeId: string): void => {
  if (!subscriptions.delete(nodeId)) return
  unsubscribeChat(nodeId)
  if (subscriptions.size > 0) return
  unsubscribeEvents?.()
  unsubscribeReconnect?.()
  unsubscribeEvents = null
  unsubscribeReconnect = null
}

export const releaseChatSubscription = (nodeId: string): void => {
  const subscription = subscriptions.get(nodeId)
  if (!subscription || --subscription.readers > 0) return
  closeChatSubscription(nodeId)
  resetChatTimeline(nodeId)
}

export const forgetChatNode = (nodeId: string): void => {
  closeChatSubscription(nodeId)
  forgetStoredChatDraft(nodeId)
  const composer = removeChatNodeState(nodeId)?.composer
  clearChatDisclosures(nodeId)
  if (!composer) return
  const drafts = [composer.draft, ...composer.failedDrafts.map((failure) => failure.draft)]
  const files = new Set(
    drafts.flatMap((draft) => draft.attachments.map(({ filePath }) => filePath))
  )
  for (const filePath of files) void api.releaseClipboardImage({ filePath }).catch(() => undefined)
}

export const loadEarlierChat = async (nodeId: string): Promise<void> => {
  const subscription = subscriptions.get(nodeId)
  const state = getNodeChatState(nodeId)
  if (!subscription || state.loading || state.loadingMore || !state.hasMore) return
  patchChatNode(nodeId, { loadingMore: true })
  try {
    const page = await api.getChatHistory(nodeId, state.oldestSeq ?? undefined, 50)
    if (subscriptions.get(nodeId) !== subscription) return
    const latest = getNodeChatState(nodeId)
    const existingIds = new Set(latest.items.map((i) => i.id))
    const older = page.items.filter((item) => !existingIds.has(item.id))
    const items = mergeChatItems(latest.items, older)
    patchChatNode(nodeId, {
      items,
      hasMore: page.has_more,
      oldestSeq: page.oldest_seq ?? latest.oldestSeq,
      loadingMore: false,
      ...reconcileChatEchoes(latest.echoes, items, latest.matchedItemIds, Date.now()),
    })
  } catch {
    if (subscriptions.get(nodeId) === subscription) patchChatNode(nodeId, { loadingMore: false })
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
    afterItemId: state.items.at(-1)?.id,
  }
  patchChatNode(nodeId, { echoes: [...state.echoes, echo] })
  return localId
}

export const settleChatEcho = (
  nodeId: string,
  localId: string | undefined,
  status?: 'queued' | 'pending_sync',
  settlement?: ChatEchoSettlement
): void => {
  if (!localId || !getChatNodeIdentity(nodeId)) return
  const { echoes, items, matchedItemIds, loading } = getNodeChatState(nodeId)
  if (!echoes.some((echo) => echo.local_id === localId)) return
  const next = status
    ? echoes.map((echo) =>
        echo.local_id === localId ? applyEchoSettlement(echo, status, settlement) : echo
      )
    : echoes.filter((echo) => echo.local_id !== localId)
  patchChatNode(
    nodeId,
    loading ? { echoes: next } : reconcileChatEchoes(next, items, matchedItemIds, Date.now())
  )
}

const hasComposerDraft = ({ draft, failedDrafts }: ChatComposerState): boolean =>
  Boolean(draft.text || draft.attachments.length || failedDrafts.length)

const updateChatComposer = (nodeId: string, composer: ChatComposerState): void => {
  const previousText = getChatDraft(nodeId)
  patchChatNode(nodeId, { composer })
  if (previousText !== composer.draft.text) {
    persistChatDraft(nodeId, composer.draft.text)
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
  if (!draft.attachments.some((attachment) => attachment.filePath === filePath)) return
  // Draft text is left untouched: image chips bind the attachment's filePath, so removed-image
  // chips render invalid in place and remaining chips renumber live instead of silently rebinding.
  setChatDraftSnapshot(nodeId, {
    ...draft,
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
