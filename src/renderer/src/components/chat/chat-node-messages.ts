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
  | { key: string; kind: 'tools'; items: ChatTimelineItem[] }

export const resolveChatNodePeer = (
  nodeId: string | null,
  fallbackName: string,
  nodes: readonly ChatNodeLookup[]
): ChatNodePeer => {
  const match = nodeId ? nodes.find((node) => node.id === nodeId) : undefined
  if (!match) return { name: fallbackName, emoji: null, nodeId: null }
  return { name: match.name, emoji: match.emoji, nodeId: match.id }
}

export const isLongChatMarkdown = (text: string): boolean =>
  text.length > 1200 || text.split('\n').length > 18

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

export const buildChatEntries = (items: ChatTimelineItem[]): ChatTimelineEntry[] => {
  const entries: ChatTimelineEntry[] = []
  let toolBucket: ChatTimelineItem[] = []
  let toolGroupKey: string | null = null
  const flushTools = () => {
    if (toolBucket.length === 0) return
    entries.push({
      key: `tools:${toolBucket[0]?.id ?? entries.length}`,
      kind: 'tools',
      items: toolBucket,
    })
    toolBucket = []
    toolGroupKey = null
  }
  for (const item of items) {
    if (item.kind === 'tool_call' && !item.outgoing) {
      const groupKey = item.group_id ?? `solo:${item.id}`
      if (toolGroupKey && toolGroupKey !== groupKey) flushTools()
      toolGroupKey = groupKey
      toolBucket.push(item)
      continue
    }
    flushTools()
    entries.push({ key: item.id, kind: 'item', item })
  }
  flushTools()
  return entries
}
