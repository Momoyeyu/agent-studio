import { api } from './api.ts'

const DRAFT_PERSIST_DEBOUNCE_MS = 200
const DRAFT_STORAGE_PREFIX = 'agent-studio:chat-draft:'
const draftPersistTimers = new Map<string, ReturnType<typeof setTimeout>>()
const syncedDraftPresence = new Map<string, boolean>()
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

const pushDraftPresence = async (nodeId: string, hasDraft: boolean): Promise<void> => {
  try {
    if (typeof api.syncChatDraft !== 'function') return
    await api.syncChatDraft(nodeId, hasDraft)
  } catch {
    // Roll back so the next draft update retries after a transient IPC/kernel failure.
    if (syncedDraftPresence.get(nodeId) === hasDraft) syncedDraftPresence.delete(nodeId)
  }
}

// Presence-only (never draft text): fires immediately on empty <-> non-empty transitions,
// serialized per node so a fast clear/send cannot be overtaken by an earlier "present" sync.
export const syncChatDraftPresence = (nodeId: string, hasDraft: boolean): void => {
  if (syncedDraftPresence.get(nodeId) === hasDraft) return
  syncedDraftPresence.set(nodeId, hasDraft)
  const prev = presenceSyncTails.get(nodeId) ?? reconcileInFlight
  const next = prev
    ? prev.then(() => pushDraftPresence(nodeId, hasDraft))
    : pushDraftPresence(nodeId, hasDraft)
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
export const syncStoredChatDrafts = (activeNodeId?: string, activeDraft = ''): void => {
  const present = new Set(listStoredChatDraftNodeIds() ?? [])
  if (activeNodeId && activeDraft) present.add(activeNodeId)
  for (const nodeId of present) syncChatDraftPresence(nodeId, true)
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
  for (const [nodeId, hasDraft] of syncedDraftPresence) {
    if (hasDraft) present.add(nodeId)
  }
  for (const nodeId of present) syncedDraftPresence.set(nodeId, true)
  const run = Promise.resolve(api.reconcileChatDrafts([...present])).then(
    () => undefined,
    () => {
      didReconcileChatDrafts = false
      for (const nodeId of present) {
        if (syncedDraftPresence.get(nodeId) === true) syncedDraftPresence.delete(nodeId)
      }
    }
  )
  const tracked = run.finally(() => {
    if (reconcileInFlight === tracked) reconcileInFlight = null
  })
  reconcileInFlight = tracked
  return tracked
}
