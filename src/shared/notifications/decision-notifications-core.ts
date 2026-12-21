import {
  type AttentionEvaluation,
  collapseSummaryText,
  DecisionAttentionTracker,
} from '../decision-attention.ts'
import {
  formatNotificationBatch,
  type NotificationBatchItem,
  pickNotificationTarget,
} from '../notification-batch.ts'
import type { NotificationNavigatePayload, StudioEvent, UiSettings, UserReport } from '../types.ts'
import { DEFAULT_UI_SETTINGS } from '../ui-settings.ts'
import { computeBadgePresentation } from './badge-presentation.ts'
import { createTimerNotificationCoalescer, type TimerNotificationCoalescer } from './coalescer.ts'
import {
  type DecisionNotificationsCoreDeps,
  type NotificationTimers,
  systemNotificationTimers,
} from './ports.ts'

export const MAX_SEEN_REPORT_IDS = 256
export const REPORT_FRESHNESS_MS = 15_000
const MIN_GRACE_DELAY_MS = 20

/**
 * Host-agnostic decision/report notification rules used by the Renderer notification controller:
 * 15s grace scheduling, 3s coalescing, badge presentation, settings
 * and focus reactions, and batchId-independent click navigation target selection.
 */
export class DecisionNotificationsCore {
  private readonly tracker = new DecisionAttentionTracker()
  private readonly coalescer: TimerNotificationCoalescer
  private readonly timers: NotificationTimers
  private settings: UiSettings = DEFAULT_UI_SETTINGS
  private readonly bufferedEvents: StudioEvent[] = []
  private readonly seenReportIds = new Set<string>()
  private readonly latestReportByTask = new Map<string, { id: string; created_at: number }>()
  private readonly reportRequestSeq = new Map<string, number>()
  private readonly startedAt: number
  private previousBadgeCount = 0
  private graceTimer: unknown = null
  private startPromise: Promise<void> | null = null
  private disposed = false

  constructor(private readonly deps: DecisionNotificationsCoreDeps) {
    this.timers = deps.timers ?? systemNotificationTimers
    this.startedAt = this.now()
    this.coalescer = createTimerNotificationCoalescer(
      (items) => this.flushBatch(items),
      this.timers,
      deps.coalesceWindowMs
    )
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get isHydrated(): boolean {
    return this.tracker.isHydrated
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  start(): Promise<void> {
    if (!this.startPromise) this.startPromise = this.bootstrap()
    return this.startPromise
  }

  private async bootstrap(): Promise<void> {
    const settings = await this.deps.getUiSettings().catch(() => DEFAULT_UI_SETTINGS)
    if (this.disposed) return
    this.settings = settings
    await this.rehydrate()
  }

  async rehydrate(): Promise<void> {
    const snapshot = await this.deps.getSnapshot().catch(() => null)
    if (!snapshot || this.disposed) return
    const result = this.tracker.hydrate(snapshot, this.now())
    this.processEvaluation(result)
    if (this.bufferedEvents.length === 0) return
    const pending = this.bufferedEvents.splice(0, this.bufferedEvents.length)
    for (const event of pending) this.handleEvent(event)
  }

  handleEvent(event: StudioEvent): void {
    if (this.disposed || event.type === 'terminal') return
    if (!this.tracker.isHydrated) {
      if (event.type !== 'recovery') {
        this.bufferedEvents.push(event)
        const cap = this.deps.maxBufferedEvents ?? Number.POSITIVE_INFINITY
        while (this.bufferedEvents.length > cap) this.bufferedEvents.shift()
      }
      return
    }
    if (event.type === 'reports') {
      if (this.settings.desktop_notifications && this.settings.notify_on_user_report) {
        void this.handleReportsEvent(event.task_id)
      }
      return
    }
    const result = this.tracker.applyEvent(event, this.now())
    if (result) this.processEvaluation(result)
  }

  updateUiSettings(next: UiSettings): void {
    if (this.disposed) return
    this.settings = next
    if (!next.desktop_notifications) this.coalescer.cancel()
    this.presentBadge(this.tracker.count, false)
  }

  handleWindowFocus(focused: boolean): void {
    if (this.disposed) return
    if (focused) this.coalescer.cancel()
    this.presentBadge(this.tracker.count, false)
  }

  refreshWindowChrome(): void {
    this.deps.resetBadgePresentation?.()
    this.presentBadge(this.tracker.count, false)
  }

  private processEvaluation(result: AttentionEvaluation): void {
    const unfocused = this.deps.isUnfocused()
    const hasNewAttention = result.newlyAttention.length > 0
    if (hasNewAttention && unfocused && this.settings.desktop_notifications) {
      const at = this.now()
      for (const item of result.newlyAttention) {
        this.coalescer.push({ ...item, kind: 'decision', at })
      }
    }
    this.presentBadge(result.count, hasNewAttention)
    this.scheduleGraceTimer(result.nextDueAt)
  }

  private presentBadge(count: number, hasNewAttention: boolean): void {
    const presentation = computeBadgePresentation(this.previousBadgeCount, {
      platform: this.deps.platform,
      dockBadgeEnabled: this.settings.dock_badge,
      count,
      unfocused: this.deps.isUnfocused(),
      hasNewAttention,
    })
    this.previousBadgeCount = this.settings.dock_badge ? count : 0
    this.deps.presentBadge(presentation)
  }

  private scheduleGraceTimer(nextDueAt: number | null): void {
    if (this.graceTimer !== null) {
      this.timers.clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
    if (nextDueAt === null || this.disposed) return
    const delay = Math.max(MIN_GRACE_DELAY_MS, nextDueAt - this.now())
    this.graceTimer = this.timers.setTimeout(() => {
      this.graceTimer = null
      if (!this.disposed) this.processEvaluation(this.tracker.tick(this.now()))
    }, delay)
  }

  private flushBatch(items: NotificationBatchItem[]): void {
    if (this.disposed || !this.deps.isUnfocused() || !this.settings.desktop_notifications) return
    const content = formatNotificationBatch(items)
    // Highest-priority item at show time (newest decision, else newest report); live clicks re-pick via onClick.
    const fallbackTarget = this.resolveTarget(items, () => true) ?? undefined
    this.deps.showNotification(content, () => this.navigateFromBatch(items), fallbackTarget)
  }

  private navigateFromBatch(items: NotificationBatchItem[]): void {
    const target = this.resolveTarget(items, (nodeId) => this.tracker.isAttentionActive(nodeId))
    this.deps.onNavigate(target)
  }

  private resolveTarget(
    items: NotificationBatchItem[],
    isStillNeedingDecision: (nodeId: string) => boolean
  ): NotificationNavigatePayload | null {
    const target = pickNotificationTarget(items, isStillNeedingDecision)
    if (!target) return null
    const task = this.tracker.getTaskContext(target.task_id)
    return task ? { ...target, project_id: task.project_id } : target
  }

  private async handleReportsEvent(taskId: string): Promise<void> {
    const seq = (this.reportRequestSeq.get(taskId) ?? 0) + 1
    this.reportRequestSeq.set(taskId, seq)
    const result = await this.deps.listReports(taskId).catch(() => null)
    if (this.disposed || this.reportRequestSeq.get(taskId) !== seq || !result?.items?.length) return
    let newest: UserReport | null = null
    for (const item of result.items) {
      if (!newest || item.created_at > newest.created_at) newest = item
    }
    if (!newest || this.seenReportIds.has(newest.id)) return
    const previous = this.latestReportByTask.get(taskId)
    const isNew = previous
      ? newest.id !== previous.id && newest.created_at >= previous.created_at
      : newest.created_at >= this.startedAt - REPORT_FRESHNESS_MS
    this.latestReportByTask.set(taskId, { id: newest.id, created_at: newest.created_at })
    if (!isNew) return

    this.seenReportIds.add(newest.id)
    if (this.seenReportIds.size > MAX_SEEN_REPORT_IDS) {
      const oldest = this.seenReportIds.values().next().value
      if (oldest) this.seenReportIds.delete(oldest)
    }
    if (!this.deps.isUnfocused() || !this.settings.desktop_notifications) return
    const task = this.tracker.getTaskContext(taskId)
    if (!task) return
    this.coalescer.push({
      kind: 'report',
      project_id: task.project_id,
      task_id: taskId,
      node_id: newest.node_id,
      task_name: task.task_name,
      node_name: newest.node_name,
      summary: collapseSummaryText(newest.title?.trim() || newest.body, 80),
      at: this.now(),
    })
  }

  dispose(): void {
    this.disposed = true
    this.coalescer.cancel()
    if (this.graceTimer !== null) {
      this.timers.clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
  }
}
