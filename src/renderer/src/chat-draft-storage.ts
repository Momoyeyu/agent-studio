import { api } from './api.ts'

const DRAFT_PERSIST_DEBOUNCE_MS = 200
const DRAFT_STORAGE_PREFIX = 'agent-studio:chat-draft:'
const draftPersistTimers = new Map<string, ReturnType<typeof setTimeout>>()
const draftPresenceByNode = new Map<string, boolean>()
const syncedDraftPresence = new Map<string, { hasDraft: boolean }>()
const presenceSyncTails = new Map<string, Promise<void>>()
let didReconcileChatDrafts = false
let reconcileInFlight: Promise<void> | null = null

const draftStorageKey = (nodeId: string) => `${DRAFT_STORAGE_PREFIX}${nodeId}`

export const readStoredDraft = (nodeId: string): string => {
  try {
    return window.sessionStorage.getItem(draftStorageKey(nodeId)) ?? ''
  } catch {
    return ''
  }
}

const writeStoredDraft = (nodeId: string, draft: string): void => {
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

// Keep synchronous storage I/O off the per-keystroke path; clearing flushes immediately.
export const scheduleDraftPersist = (
  nodeId: string,
  draft: string,
  readLatest: () => string
): void => {
  const pending = draftPersistTimers.get(nodeId)
  if (pending) clearTimeout(pending)
  if (!draft) {
    draftPersistTimers.delete(nodeId)
    writeStoredDraft(nodeId, '')
    return
  }
  draftPersistTimers.set(
    nodeId,
    setTimeout(() => {
      draftPersistTimers.delete(nodeId)
      writeStoredDraft(nodeId, readLatest())
    }, DRAFT_PERSIST_DEBOUNCE_MS)
  )
}

const pushDraftPresence = async (nodeId: string, request: { hasDraft: boolean }): Promise<void> => {
  try {
    if (!draftPresenceByNode.has(nodeId) || typeof api.syncChatDraft !== 'function') return
    await api.syncChatDraft(nodeId, request.hasDraft)
  } catch {
    // Roll back so the next draft update retries after a transient IPC/kernel failure.
    if (syncedDraftPresence.get(nodeId) === request) syncedDraftPresence.delete(nodeId)
  }
}

export const forgetStoredChatDraft = (nodeId: string): void => {
  scheduleDraftPersist(nodeId, '', () => '')
  draftPresenceByNode.delete(nodeId)
  syncedDraftPresence.delete(nodeId)
  presenceSyncTails.delete(nodeId)
}

// Presence-only (never draft text): fires immediately on empty <-> non-empty transitions,
// serialized per node so a fast clear/send cannot be overtaken by an earlier "present" sync.
export const syncChatDraftPresence = (nodeId: string, hasDraft: boolean): void => {
  draftPresenceByNode.set(nodeId, hasDraft)
  if (syncedDraftPresence.get(nodeId)?.hasDraft === hasDraft) return
  const request = { hasDraft }
  syncedDraftPresence.set(nodeId, request)
  const previous = presenceSyncTails.get(nodeId)
  const next =
    previous || reconcileInFlight
      ? Promise.all([previous, reconcileInFlight]).then(() => pushDraftPresence(nodeId, request))
      : pushDraftPresence(nodeId, request)
  presenceSyncTails.set(nodeId, next)
  void next.finally(() => {
    if (presenceSyncTails.get(nodeId) === next) presenceSyncTails.delete(nodeId)
  })
}

// Returns null when sessionStorage is unreadable so callers never treat "unknown" as "empty".
const listStoredChatDraftNodeIds = (): string[] | null => {
  try {
    const storage = window.sessionStorage
    const ids: string[] = []
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (!key?.startsWith(DRAFT_STORAGE_PREFIX)) continue
      if (storage.getItem(key)) ids.push(key.slice(DRAFT_STORAGE_PREFIX.length))
    }
    return ids
  } catch {
    return null
  }
}

// Re-announce drafts already in memory or sessionStorage when Chat mounts after a reload.
export const syncStoredChatDrafts = (): void => {
  for (const nodeId of listStoredChatDraftNodeIds() ?? []) {
    if (draftPresenceByNode.get(nodeId) !== false) syncChatDraftPresence(nodeId, true)
  }
}

// One-shot startup reconcile (single window: sessionStorage is empty after a full app quit, so
// leftover DB Chat markers must be cleared). Skipped when storage is unreadable; idempotent.
export const reconcileStoredChatDrafts = (): Promise<void> => {
  if (didReconcileChatDrafts) return reconcileInFlight ?? Promise.resolve()
  const storedIds = listStoredChatDraftNodeIds()
  if (storedIds === null || typeof api.reconcileChatDrafts !== 'function') {
    return Promise.resolve()
  }
  didReconcileChatDrafts = true
  const present = new Set(storedIds)
  for (const [nodeId, hasDraft] of draftPresenceByNode) {
    if (hasDraft) present.add(nodeId)
    else present.delete(nodeId)
  }
  const announcements = new Map([...present].map((nodeId) => [nodeId, { hasDraft: true }]))
  for (const [nodeId, request] of announcements) syncedDraftPresence.set(nodeId, request)
  const run = Promise.all([...presenceSyncTails.values()])
    .then(() => api.reconcileChatDrafts([...present]))
    .then(() => undefined)
    .catch(() => {
      didReconcileChatDrafts = false
      for (const [nodeId, request] of announcements) {
        if (syncedDraftPresence.get(nodeId) === request) syncedDraftPresence.delete(nodeId)
      }
    })
  const tracked = run.finally(() => {
    if (reconcileInFlight === tracked) reconcileInFlight = null
  })
  reconcileInFlight = tracked
  return tracked
}

export const syncChatDraftsAfterReconnect = (): void => {
  syncedDraftPresence.clear()
  void reconcileStoredChatDrafts()
  for (const [nodeId, hasDraft] of draftPresenceByNode) syncChatDraftPresence(nodeId, hasDraft)
  syncStoredChatDrafts()
}
