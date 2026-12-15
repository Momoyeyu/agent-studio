import type {
  ChatDeliveryInfo,
  ChatOutgoingMessageInfo,
  ChatTimelineItem,
} from '../../../../shared/chat-types.ts'

export interface ChatNodeLookup {
  id: string
  name: string
  emoji: string | null
}

export interface ChatNodePeer {
  name: string
  emoji: string | null
  nodeId: string | null
}

export type ChatTimelineEntry =
  | { key: string; kind: 'item'; item: ChatTimelineItem }
  | { key: string; kind: 'process'; items: ChatTimelineItem[] }

export interface ChatProcessSummary {
  label: string
  running: boolean
  failed: boolean
}

export const resolveChatNodePeer = (
  nodeId: string | null,
  fallbackName: string,
  nodes: readonly ChatNodeLookup[]
): ChatNodePeer => {
  const match = nodeId ? nodes.find((node) => node.id === nodeId) : undefined
  if (!match) return { name: fallbackName, emoji: null, nodeId: null }
  return { name: match.name, emoji: match.emoji, nodeId: match.id }
}

export const chatDeliveryKey = (itemId: string, delivery: ChatDeliveryInfo): string =>
  `${itemId}:${delivery.from_id ?? delivery.from}:${delivery.kind}:${delivery.body.slice(0, 48)}`

export const outgoingDeliveryStatus = (
  delivery: ChatOutgoingMessageInfo['delivery']
): { label: string; failed: boolean } | null => {
  if (delivery === 'pending') return { label: '排队中', failed: false }
  if (delivery === 'delivered') return { label: '已送达', failed: false }
  if (delivery === 'failed') return { label: '投递失败', failed: true }
  return null
}

const isTurnBoundary = (item: ChatTimelineItem): boolean =>
  item.kind === 'user' || item.kind === 'system' || Boolean(item.deliveries?.length)

const findFinalIndex = (turn: ChatTimelineItem[], start: number): number => {
  let lastFinal = -1
  let lastFallback = -1
  for (let i = start; i < turn.length; i += 1) {
    const item = turn[i]
    if (!item || item.kind !== 'assistant') continue
    if (item.turn_role === 'final') lastFinal = i
    else if (item.turn_role !== 'process') lastFallback = i
  }
  return lastFinal >= 0 ? lastFinal : lastFallback
}

const pushProcess = (entries: ChatTimelineEntry[], items: ChatTimelineItem[]) => {
  const first = items[0]
  if (!first) return
  entries.push({ key: `process:${first.id}`, kind: 'process', items })
}

const appendTurnEntries = (entries: ChatTimelineEntry[], turn: ChatTimelineItem[]) => {
  let start = 0
  while (start < turn.length) {
    const finalIdx = findFinalIndex(turn, start)
    const end = finalIdx >= 0 ? finalIdx : turn.length
    if (end > start) pushProcess(entries, turn.slice(start, end))
    const finalItem = finalIdx >= 0 ? turn[finalIdx] : undefined
    if (!finalItem) break
    entries.push({ key: finalItem.id, kind: 'item', item: finalItem })
    start = finalIdx + 1
  }
}

export const buildChatEntries = (items: ChatTimelineItem[]): ChatTimelineEntry[] => {
  const entries: ChatTimelineEntry[] = []
  let turn: ChatTimelineItem[] = []
  let segmentId: string | null = null
  const flushTurn = () => {
    if (turn.length > 0) appendTurnEntries(entries, turn)
    turn = []
  }
  for (const item of items) {
    if (isTurnBoundary(item)) {
      flushTurn()
      entries.push({ key: item.id, kind: 'item', item })
      segmentId = item.segment_id
      continue
    }
    if (turn.length > 0 && item.segment_id !== segmentId) flushTurn()
    segmentId = item.segment_id
    turn.push(item)
  }
  flushTurn()
  return entries
}

const stepSummary = (item: ChatTimelineItem): string => {
  if (item.tool) return item.tool.summary || item.tool.name
  if (item.outgoing) {
    const verb = item.outgoing.kind === 'report' ? '汇报至' : '发送至'
    return `${verb} ${item.outgoing.to}`
  }
  if (item.kind === 'thinking') return '思考过程'
  const firstLine = item.text.trim().split('\n')[0] ?? ''
  return firstLine ? firstLine.slice(0, 60) : '回复'
}

export const summarizeChatProcess = (items: ChatTimelineItem[]): ChatProcessSummary => {
  let runningItem: ChatTimelineItem | undefined
  let failed = false
  for (const item of items) {
    if (item.tool?.status === 'running') runningItem = item
    if (item.tool?.status === 'error') failed = true
  }
  if (runningItem) {
    const detail = runningItem.tool?.summary || runningItem.tool?.name || '工具'
    return { label: `正在执行 ${detail}`, running: true, failed }
  }
  const first = items[0]
  const label = items.length === 1 && first ? stepSummary(first) : `${items.length} 个步骤`
  return { label, running: false, failed }
}
