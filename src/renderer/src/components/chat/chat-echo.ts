import type { ChatTimelineItem } from '../../../../shared/chat-types.ts'

export type ChatEchoStatus = 'sending' | 'queued' | 'pending_sync'

export interface LocalChatEcho {
  local_id: string
  text: string
  sent_at: number
  status: ChatEchoStatus
  message_id?: string
  queued_reason?: string
  afterSeq?: number
  afterItemId?: string
}

export interface ChatEchoSettlement {
  message_id?: string
  queued_reason?: string
}

export const applyEchoSettlement = (
  echo: LocalChatEcho,
  status: 'queued' | 'pending_sync',
  settlement?: ChatEchoSettlement
): LocalChatEcho => ({
  ...echo,
  status,
  ...(settlement?.message_id ? { message_id: settlement.message_id } : {}),
  queued_reason:
    status === 'queued' ? (settlement?.queued_reason ?? echo.queued_reason) : undefined,
})

export const ECHO_CLOCK_TOLERANCE_MS = 5_000
export const ECHO_MATCH_WINDOW_MS = 10 * 60_000
export const ECHO_RETENTION_MS = 30 * 60_000

export const normalizeEchoText = (value: string): string => value.replace(/\r\n/g, '\n').trim()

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

export interface EchoReconcileResult {
  echoes: LocalChatEcho[]
  matchedItemIds: ReadonlySet<string>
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
  const nextEchoes = currentEchoes.filter((echo) => now - echo.sent_at <= ECHO_RETENTION_MS)
  const stableEchoes =
    nextEchoes.length === currentEchoes.length ? (currentEchoes as LocalChatEcho[]) : nextEchoes
  const presentIds = new Set(items.map((item) => item.id))
  const matchedItemIds = new Set<string>()
  for (const id of previousMatchedIds) {
    if (presentIds.has(id)) matchedItemIds.add(id)
  }
  const finalize = (echoes: LocalChatEcho[]): EchoReconcileResult => ({
    echoes,
    matchedItemIds: sameIdSet(matchedItemIds, previousMatchedIds)
      ? previousMatchedIds
      : matchedItemIds,
  })

  if (nextEchoes.length === 0) return finalize(stableEchoes)

  const echoAnchors = nextEchoes.map(
    (echo) =>
      echo.afterSeq ??
      (echo.afterItemId ? items.find((item) => item.id === echo.afterItemId)?.seq : undefined)
  )
  const consumedEchoIndexes = new Set<number>()
  const userItems = items
    .filter((item) => item.kind === 'user' && !matchedItemIds.has(item.id))
    .sort((a, b) => a.seq - b.seq)

  for (const item of userItems) {
    const candidates: number[] = []
    for (const [index, echo] of nextEchoes.entries()) {
      if (consumedEchoIndexes.has(index)) continue
      const anchor = echoAnchors[index]
      if (anchor !== undefined && item.seq <= anchor) continue
      if (!isEchoTimestampMatch(echo.sent_at, item.created_at, now)) continue
      if (isEchoTextMatch(echo.text, item.text, item.truncated === true)) candidates.push(index)
    }
    // Identical in-flight prompts can resolve differently. Wait for an RPC result to distinguish them.
    const matchIndex =
      candidates.find((index) => nextEchoes[index]?.status === 'pending_sync') ??
      candidates.find((index) => nextEchoes[index]?.status === 'queued') ??
      (candidates.length === 1 ? candidates[0] : undefined)
    if (matchIndex === undefined) continue
    consumedEchoIndexes.add(matchIndex)
    matchedItemIds.add(item.id)
  }

  if (consumedEchoIndexes.size === 0) return finalize(stableEchoes)
  return finalize(nextEchoes.filter((_, index) => !consumedEchoIndexes.has(index)))
}
