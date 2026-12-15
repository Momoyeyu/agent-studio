import { collapseSummaryText, type DecisionAttentionItem } from './decision-attention.ts'
import type { NotificationNavigatePayload } from './types.ts'

export const NOTIFICATION_COALESCE_MS = 3_000

export interface NotificationBatchItem extends DecisionAttentionItem {
  kind: 'decision' | 'report'
  at: number
}

export interface NotificationBatchContent {
  title: string
  body: string
}

const formatPreviewLine = (item: NotificationBatchItem): string => {
  const where = item.task_name ? `${item.task_name} · ${item.node_name}` : item.node_name
  const summary = collapseSummaryText(item.summary, 40)
  return summary ? `${where}：${summary}` : where
}

export const formatNotificationBatch = (
  items: readonly NotificationBatchItem[]
): NotificationBatchContent => {
  const first = items[0]
  if (!first) return { title: '需要你的决策', body: '' }
  const decisions = items.filter((item) => item.kind === 'decision')
  const onlyReports = decisions.length === 0

  if (items.length === 1) {
    const where = first.task_name ? `${first.task_name} · ${first.node_name}` : first.node_name
    const summary = collapseSummaryText(first.summary, 80)
    return {
      title: onlyReports ? '新的关键汇报' : '需要你的决策',
      body: summary ? `${where}\n${summary}` : where,
    }
  }

  const count = items.length
  const title = onlyReports
    ? `${count} 个 Agent 发来关键汇报`
    : `${decisions.length || count} 个 Agent 需要你决策`
  const ordered = onlyReports ? items : [...decisions, ...items.filter((i) => i.kind === 'report')]
  const lines = ordered.slice(0, 2).map(formatPreviewLine)
  lines.push(`等 ${count} 个 Agent 待处理`)
  return { title, body: lines.join('\n') }
}

export const pickNotificationTarget = (
  items: readonly NotificationBatchItem[],
  isStillNeedingDecision: (nodeId: string) => boolean
): NotificationNavigatePayload | null => {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item && item.kind === 'decision' && isStillNeedingDecision(item.node_id)) {
      return { project_id: item.project_id, task_id: item.task_id, node_id: item.node_id }
    }
  }
  const last = items[items.length - 1]
  return last ? { project_id: last.project_id, task_id: last.task_id, node_id: last.node_id } : null
}

export class NotificationCoalescer {
  private readonly pending = new Map<string, NotificationBatchItem>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly onFlush: (items: NotificationBatchItem[]) => void,
    private readonly windowMs: number = NOTIFICATION_COALESCE_MS
  ) {}

  get size(): number {
    return this.pending.size
  }

  push(item: NotificationBatchItem): void {
    if (item.kind === 'decision') this.pending.delete(`report:${item.node_id}`)
    else if (this.pending.has(`decision:${item.node_id}`)) return
    this.pending.set(`${item.kind}:${item.node_id}`, item)
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flushNow()
    }, this.windowMs)
  }

  flushNow(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.pending.size === 0) return
    const items = [...this.pending.values()]
    this.pending.clear()
    this.onFlush(items)
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pending.clear()
  }
}
