import type {
  ChatDeliveryInfo,
  ChatTimelineItem,
  ChatToolCallInfo,
} from '../../../../shared/chat-types.ts'
import type { RendererMessageDelivery } from '../../unconfirmed-messages.ts'
import { briefToolFailure, buildToolErrorInfo } from './chat-errors.ts'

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
  | { key: string; kind: 'process'; items: ChatTimelineItem[]; hasTrailingError?: boolean }

export interface ChatProcessSummary {
  label: string
  running: boolean
  failed: boolean
  errorTitle?: string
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
  delivery: RendererMessageDelivery | null
): { label: string; failed: boolean } | null => {
  if (delivery === 'pending') return { label: '排队中', failed: false }
  if (delivery === 'unconfirmed') return { label: '待确认', failed: false }
  if (delivery === 'delivered') return { label: '已送达', failed: false }
  if (delivery === 'failed') return { label: '投递失败', failed: true }
  return null
}

export const isEmptySystemTombstone = (item: ChatTimelineItem): boolean =>
  item.kind === 'system' &&
  !item.text.trim() &&
  !item.divider &&
  !item.error &&
  !item.deliveries?.length &&
  !item.outgoing &&
  !item.tool

const isTurnBoundary = (item: ChatTimelineItem): boolean =>
  item.kind === 'user' ||
  item.kind === 'system' ||
  Boolean(item.deliveries?.length) ||
  Boolean(item.error)

const isStandalone = (item: ChatTimelineItem): boolean =>
  isTurnBoundary(item) || item.kind === 'assistant'

const pushProcess = (
  entries: ChatTimelineEntry[],
  items: ChatTimelineItem[],
  hasTrailingError = false
) => {
  const first = items[0]
  if (!first) return
  entries.push({
    key: `process:${first.id}`,
    kind: 'process',
    items,
    ...(hasTrailingError ? { hasTrailingError } : {}),
  })
}

const buildTrailingToolErrorItem = (cluster: ChatTimelineItem[]): ChatTimelineItem | null => {
  for (let i = cluster.length - 1; i >= 0; i -= 1) {
    const item = cluster[i]
    if (!item?.tool) continue
    const error = buildToolErrorInfo(item)
    if (!error) return null
    const id = `tool-error:${item.id}`
    return {
      id,
      segment_id: item.segment_id,
      seq: item.seq,
      kind: 'system',
      created_at: item.created_at,
      text: error.title,
      error,
    }
  }
  return null
}

export interface BuildChatEntriesOptions {
  turnActive?: boolean
}

export const buildChatEntries = (
  items: ChatTimelineItem[],
  options: BuildChatEntriesOptions = {}
): ChatTimelineEntry[] => {
  const entries: ChatTimelineEntry[] = []
  let cluster: ChatTimelineItem[] = []
  let segmentId: string | null = null
  const flushCluster = () => {
    if (cluster.length > 0) pushProcess(entries, cluster)
    cluster = []
  }
  for (const item of items) {
    if (isEmptySystemTombstone(item)) continue
    if (isStandalone(item) || (cluster.length > 0 && item.segment_id !== segmentId)) {
      flushCluster()
    }
    segmentId = item.segment_id
    if (isStandalone(item)) entries.push({ key: item.id, kind: 'item', item })
    else cluster.push(item)
  }
  if (cluster.length > 0) {
    const errorItem = options.turnActive ? null : buildTrailingToolErrorItem(cluster)
    pushProcess(entries, cluster, Boolean(errorItem))
    if (errorItem) entries.push({ key: errorItem.id, kind: 'item', item: errorItem })
  }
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

export const summarizeChatProcess = (
  items: ChatTimelineItem[],
  options: { hasTrailingError?: boolean; live?: boolean } = {}
): ChatProcessSummary => {
  const live = options.live !== false
  let runningItem: ChatTimelineItem | undefined
  let failedTool: ChatToolCallInfo | undefined
  for (const item of items) {
    if (live && item.tool?.status === 'running') runningItem = item
    if (item.tool?.status === 'error') failedTool = item.tool
  }
  const failed = Boolean(failedTool)
  const errorTitle =
    failedTool && !options.hasTrailingError ? briefToolFailure(failedTool) : undefined
  if (runningItem) {
    const label = runningItem.tool?.summary || runningItem.tool?.name || '工具'
    return { label, running: true, failed, ...(errorTitle ? { errorTitle } : {}) }
  }
  const first = items[0]
  const label = items.length === 1 && first ? stepSummary(first) : `${items.length} 个步骤`
  return { label, running: false, failed, ...(errorTitle ? { errorTitle } : {}) }
}

export const shouldShowTurnIndicator = (
  entries: readonly ChatTimelineEntry[],
  turnActive: boolean
): boolean => {
  if (!turnActive) return false
  const tail = entries[entries.length - 1]
  if (tail?.kind === 'process' && summarizeChatProcess(tail.items).running) return false
  return true
}
