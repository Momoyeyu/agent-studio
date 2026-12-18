import { api } from './api.ts'

const DRAFT_PERSIST_DEBOUNCE_MS = 200
const DRAFT_STORAGE_PREFIX = 'agent-studio:chat-draft:'
const draftPersistTimers = new Map<string, ReturnType<typeof setTimeout>>()
const syncedDraftPresence = new Map<string, boolean>()
const presenceSyncTails = new Map<string, Promise<void>>()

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
  const prev = presenceSyncTails.get(nodeId)
  const next = prev
    ? prev.then(() => pushDraftPresence(nodeId, hasDraft))
    : pushDraftPresence(nodeId, hasDraft)
  presenceSyncTails.set(nodeId, next)
  void next.finally(() => {
    if (presenceSyncTails.get(nodeId) === next) presenceSyncTails.delete(nodeId)
  })
}

// Re-announce drafts already in memory or sessionStorage when Chat mounts after a reload.
export const syncStoredChatDrafts = (activeNodeId?: string, activeDraft = ''): void => {
  const present = new Set<string>()
  if (activeNodeId && activeDraft) present.add(activeNodeId)
  try {
    const storage = window.sessionStorage
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (!key?.startsWith(DRAFT_STORAGE_PREFIX)) continue
      if (storage.getItem(key)) present.add(key.slice(DRAFT_STORAGE_PREFIX.length))
    }
  } catch {
    // sessionStorage may be unavailable.
  }
  for (const nodeId of present) syncChatDraftPresence(nodeId, true)
}
