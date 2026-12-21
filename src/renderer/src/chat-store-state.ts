import { useSyncExternalStore } from 'react'
import type {
  ChatCapability,
  ChatSessionSegment,
  ChatTimelineItem,
} from '../../shared/chat-types.ts'
import { readStoredDraft } from './chat-draft-storage.ts'
import type { LocalChatEcho } from './components/chat/chat-echo.ts'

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

export interface ChatComposerState {
  draft: ChatDraftSnapshot
  failedDrafts: FailedChatDraft[]
}

interface NodeChatState {
  identity: symbol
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

export const EMPTY_CHAT_TIMELINE = {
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
} satisfies Omit<NodeChatState, 'composer' | 'identity' | 'reason'>

const EMPTY_STATE: NodeChatState = {
  ...EMPTY_CHAT_TIMELINE,
  identity: Symbol(),
  composer: { draft: { text: '', attachments: [] }, failedDrafts: [] },
}

let byNode: Record<string, NodeChatState> = {}
const listeners = new Set<() => void>()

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
  const initial = { ...EMPTY_STATE, identity: Symbol(), composer }
  byNode[nodeId] = initial
  return initial
}

export const patchChatNode = (nodeId: string, patch: Partial<NodeChatState>) => {
  const current = getNodeChatState(nodeId)
  const keys = Object.keys(patch) as Array<keyof NodeChatState>
  if (keys.every((key) => Object.is(current[key], patch[key]))) return
  emit({ ...byNode, [nodeId]: { ...current, ...patch } })
}

export const removeChatNodeState = (nodeId: string): NodeChatState | undefined => {
  const previous = byNode[nodeId]
  if (!previous) return
  const next = { ...byNode }
  delete next[nodeId]
  emit(next)
  return previous
}

export const getChatNodeIdentity = (nodeId: string): symbol | undefined => byNode[nodeId]?.identity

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
