import type { ChatTimelineItem } from '../../../../shared/chat-types.ts'

export type ChatEchoStatus = 'sending' | 'pending_sync'

export interface LocalChatEcho {
  local_id: string
  text: string
  sent_at: number
  status: ChatEchoStatus
}

export const ECHO_SYNC_TIMEOUT_MS = 15_000
export const ECHO_CLOCK_TOLERANCE_MS = 5_000
export const ECHO_MATCH_WINDOW_MS = 10 * 60_000
export const ECHO_RETENTION_MS = 30 * 60_000

export const normalizeEchoText = (value: string): string => value.replace(/\r\n/g, '\n').trim()

export const hashEchoText = (value: string): string => {
  const normalized = normalizeEchoText(value)
  let hash = 0x811c9dc5
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${normalized.length}:${(hash >>> 0).toString(16)}`
}

export const isEchoTextMatch = (
  sentText: string,
  incomingText: string,
  truncated = false
): boolean => {
  const sent = normalizeEchoText(sentText)
  const incoming = normalizeEchoText(incomingText)
  if (!sent || !incoming) return false
  if (sent === incoming) return true
  if (truncated || sent.length > 512) {
    return sent.slice(0, 512) === incoming.slice(0, 512)
  }
  return false
}

export const isEchoTimestampMatch = (
  sentAt: number,
  createdAt: number | null,
  now: number
): boolean => {
  if (now - sentAt > ECHO_RETENTION_MS) return false
  if (createdAt === null) return true
  return createdAt >= sentAt - ECHO_CLOCK_TOLERANCE_MS && createdAt <= sentAt + ECHO_MATCH_WINDOW_MS
}

export const refreshEchoStatuses = (
  echoes: readonly LocalChatEcho[],
  now: number
): LocalChatEcho[] => {
  let changed = false
  const next: LocalChatEcho[] = []
  for (const echo of echoes) {
    if (now - echo.sent_at > ECHO_RETENTION_MS) {
      changed = true
      continue
    }
    if (echo.status === 'sending' && now - echo.sent_at >= ECHO_SYNC_TIMEOUT_MS) {
      changed = true
      next.push({ ...echo, status: 'pending_sync' })
    } else {
      next.push(echo)
    }
  }
  return changed ? next : [...echoes]
}

export interface EchoReconcileResult {
  echoes: LocalChatEcho[]
  matchedItemIds: Set<string>
}

const sameIdSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

export const reconcileChatEchoes = (
  currentEchoes: readonly LocalChatEcho[],
  items: readonly ChatTimelineItem[],
  previousMatchedIds: ReadonlySet<string>,
  now: number
): EchoReconcileResult => {
  const nextEchoes = refreshEchoStatuses(currentEchoes, now)
  const echoesChanged =
    nextEchoes.length !== currentEchoes.length ||
    nextEchoes.some((echo, i) => echo !== currentEchoes[i])
  const presentIds = new Set(items.map((item) => item.id))
  const matchedItemIds = new Set<string>()
  for (const id of previousMatchedIds) {
    if (presentIds.has(id)) matchedItemIds.add(id)
  }

  if (nextEchoes.length === 0) {
    return {
      echoes: echoesChanged ? nextEchoes : (currentEchoes as LocalChatEcho[]),
      matchedItemIds: sameIdSet(matchedItemIds, previousMatchedIds)
        ? new Set(previousMatchedIds)
        : matchedItemIds,
    }
  }

  const consumedEchoIndexes = new Set<number>()
  const userItems = items
    .filter((item) => item.kind === 'user' && !matchedItemIds.has(item.id))
    .sort((a, b) => a.seq - b.seq)

  for (const item of userItems) {
    const matchIndex = nextEchoes.findIndex(
      (echo, index) =>
        !consumedEchoIndexes.has(index) &&
        isEchoTimestampMatch(echo.sent_at, item.created_at, now) &&
        isEchoTextMatch(echo.text, item.text, item.truncated === true)
    )
    if (matchIndex >= 0) {
      consumedEchoIndexes.add(matchIndex)
      matchedItemIds.add(item.id)
    }
  }

  if (consumedEchoIndexes.size === 0) {
    return {
      echoes: echoesChanged ? nextEchoes : (currentEchoes as LocalChatEcho[]),
      matchedItemIds,
    }
  }
  return {
    echoes: nextEchoes.filter((_, index) => !consumedEchoIndexes.has(index)),
    matchedItemIds,
  }
}
