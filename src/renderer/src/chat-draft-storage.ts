import { api } from './api.ts'

const DRAFT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const DRAFT_STORAGE_PREFIX = 'agent-studio:chat-draft:'
const FALLBACK_DRAFT_PREFIX = 'agent-studio:chat-draft-fallback:'
const draftPresenceByNode = new Map<string, boolean>()
const syncedDraftPresence = new Map<string, { hasDraft: boolean }>()
const presenceSyncTails = new Map<string, Promise<void>>()
let didReconcileChatDrafts = false
let reconcileInFlight: Promise<void> | null = null

type DraftStorage = 'localStorage' | 'sessionStorage'

interface StoredChatDraft {
  text: string
  updatedAt: number
}

const accessDraftStorage = <T>(
  name: DraftStorage,
  operation: (storage: Storage) => T
): T | undefined => {
  try {
    return operation(window[name])
  } catch {
    return undefined
  }
}

const removeSessionDraft = (nodeId: string) =>
  accessDraftStorage('sessionStorage', (storage) => {
    storage.removeItem(`${DRAFT_STORAGE_PREFIX}${nodeId}`)
    storage.removeItem(`${FALLBACK_DRAFT_PREFIX}${nodeId}`)
  })

const writeStoredDraft = (nodeId: string, record: StoredChatDraft): void => {
  const json = JSON.stringify(record)
  const persisted = accessDraftStorage('localStorage', (storage) => {
    storage.setItem(`${DRAFT_STORAGE_PREFIX}${nodeId}`, json)
    return true
  })
  if (persisted) {
    removeSessionDraft(nodeId)
    return
  }
  const fallback = accessDraftStorage('sessionStorage', (storage) => {
    storage.setItem(`${FALLBACK_DRAFT_PREFIX}${nodeId}`, json)
    storage.removeItem(`${DRAFT_STORAGE_PREFIX}${nodeId}`)
    return true
  })
  if (fallback) {
    accessDraftStorage('localStorage', (storage) =>
      storage.removeItem(`${DRAFT_STORAGE_PREFIX}${nodeId}`)
    )
  }
}

const parseStoredDraft = (raw: string, now: number): StoredChatDraft | null => {
  try {
    const record = JSON.parse(raw) as Partial<StoredChatDraft> | null
    if (typeof record?.text !== 'string' || !record.text) return null
    const { text, updatedAt } = record
    if (
      typeof updatedAt === 'number' &&
      Number.isSafeInteger(updatedAt) &&
      updatedAt >= 0 &&
      updatedAt <= now &&
      now - updatedAt < DRAFT_RETENTION_MS
    ) {
      return { text, updatedAt }
    }
  } catch {
    // A malformed record is treated as expired.
  }
  return null
}

// Undefined is absent or unreadable. Null is an invalid record just removed from storage.
const readDraftRecord = (name: DraftStorage, key: string, now: number) => {
  const raw = accessDraftStorage(name, (storage) => storage.getItem(key))
  if (raw == null) return undefined
  const record = parseStoredDraft(raw, now)
  if (!record) accessDraftStorage(name, (storage) => storage.removeItem(key))
  return record
}

export const readStoredDraft = (nodeId: string): string => {
  const now = Date.now()
  const localDraft = readDraftRecord('localStorage', `${DRAFT_STORAGE_PREFIX}${nodeId}`, now)
  const fallback = readDraftRecord('sessionStorage', `${FALLBACK_DRAFT_PREFIX}${nodeId}`, now)
  if (fallback && (!localDraft || fallback.updatedAt >= localDraft.updatedAt)) {
    writeStoredDraft(nodeId, fallback)
    return fallback.text
  }
  if (localDraft) return localDraft.text
  if (localDraft === null || fallback === null) {
    removeSessionDraft(nodeId)
    return ''
  }
  const legacy = accessDraftStorage('sessionStorage', (storage) =>
    storage.getItem(`${DRAFT_STORAGE_PREFIX}${nodeId}`)
  )
  if (legacy) writeStoredDraft(nodeId, { text: legacy, updatedAt: now })
  else if (legacy === '') removeSessionDraft(nodeId)
  return legacy ?? ''
}

// The native quit path can tear down the WebView without a renderer flush.
export const persistChatDraft = (nodeId: string, text: string): void => {
  if (text) {
    writeStoredDraft(nodeId, { text, updatedAt: Date.now() })
    return
  }
  accessDraftStorage('localStorage', (storage) =>
    storage.removeItem(`${DRAFT_STORAGE_PREFIX}${nodeId}`)
  )
  removeSessionDraft(nodeId)
}

const pushDraftPresence = async (nodeId: string, request: { hasDraft: boolean }): Promise<void> => {
  try {
    if (!draftPresenceByNode.has(nodeId) && !syncedDraftPresence.has(nodeId)) return
    if (typeof api.syncChatDraft !== 'function') return
    await api.syncChatDraft(nodeId, request.hasDraft)
  } catch {
    // Roll back so the next draft update retries after a transient IPC/kernel failure.
    if (syncedDraftPresence.get(nodeId) === request) syncedDraftPresence.delete(nodeId)
  }
}

export const forgetStoredChatDraft = (nodeId: string): void => {
  persistChatDraft(nodeId, '')
  draftPresenceByNode.delete(nodeId)
  syncedDraftPresence.delete(nodeId)
  presenceSyncTails.delete(nodeId)
}

// Presence-only (never draft text): fires immediately on empty <-> non-empty transitions,
// serialized per node so a fast clear/send cannot be overtaken by an earlier "present" sync.
const announceDraftPresence = (nodeId: string, hasDraft: boolean): void => {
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

export const syncChatDraftPresence = (nodeId: string, hasDraft: boolean): void => {
  draftPresenceByNode.set(nodeId, hasDraft)
  announceDraftPresence(nodeId, hasDraft)
}

const listDraftNodeIds = (name: DraftStorage, prefixes: readonly string[]) =>
  accessDraftStorage(name, (storage) => {
    const ids: string[] = []
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      const prefix = prefixes.find((prefix) => key?.startsWith(prefix))
      if (key && prefix && key.length > prefix.length) ids.push(key.slice(prefix.length))
    }
    return ids
  })

const listStoredChatDrafts = () => {
  const localIds = listDraftNodeIds('localStorage', [DRAFT_STORAGE_PREFIX])
  const sessionIds = listDraftNodeIds('sessionStorage', [
    DRAFT_STORAGE_PREFIX,
    FALLBACK_DRAFT_PREFIX,
  ])
  const ids = new Set([...(localIds ?? []), ...(sessionIds ?? [])])
  const present = new Set([...ids].filter((nodeId) => readStoredDraft(nodeId)))
  return { present, complete: localIds !== undefined && sessionIds !== undefined }
}

// Disk-only drafts are scanned again for expiry, separately from open drafts in memory.
export const syncStoredChatDrafts = (): void => {
  const { present, complete } = listStoredChatDrafts()
  for (const nodeId of present) {
    if (draftPresenceByNode.get(nodeId) !== false) announceDraftPresence(nodeId, true)
  }
  if (!complete) return
  for (const [nodeId, { hasDraft }] of syncedDraftPresence) {
    if (hasDraft && !draftPresenceByNode.has(nodeId) && !present.has(nodeId)) {
      announceDraftPresence(nodeId, false)
    }
  }
}

export const reconcileStoredChatDrafts = (reconnect = false): Promise<void> => {
  if (reconcileInFlight) return reconcileInFlight
  if (!reconnect && didReconcileChatDrafts) return Promise.resolve()
  const { present, complete } = listStoredChatDrafts()
  for (const [nodeId, hasDraft] of draftPresenceByNode) {
    if (hasDraft) present.add(nodeId)
    else present.delete(nodeId)
  }
  if (!complete || typeof api.reconcileChatDrafts !== 'function') {
    // An unreadable store leaves the authoritative set unknown. Keep known drafts protected.
    for (const nodeId of present) announceDraftPresence(nodeId, true)
    for (const [nodeId, hasDraft] of draftPresenceByNode) {
      if (!hasDraft) announceDraftPresence(nodeId, false)
    }
    return Promise.resolve()
  }
  didReconcileChatDrafts = true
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
  if (reconcileInFlight) {
    void reconcileInFlight.then(() => reconcileStoredChatDrafts(true))
    return
  }
  void reconcileStoredChatDrafts(true)
}
