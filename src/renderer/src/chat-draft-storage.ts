const DRAFT_PERSIST_DEBOUNCE_MS = 200
const draftPersistTimers = new Map<string, ReturnType<typeof setTimeout>>()

const draftStorageKey = (nodeId: string) => `agent-studio:chat-draft:${nodeId}`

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
