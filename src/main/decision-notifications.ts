import { type BaseWindow, Notification, type WebContentsView } from 'electron'
import {
  type AttentionEvaluation,
  collapseSummaryText,
  DecisionAttentionTracker,
} from '../shared/decision-attention.ts'
import { IPC } from '../shared/ipc.ts'
import {
  formatNotificationBatch,
  type NotificationBatchItem,
  NotificationCoalescer,
  pickNotificationTarget,
} from '../shared/notification-batch.ts'
import type { StudioEvent, StudioSnapshot, UiSettings, UserReport } from '../shared/types.ts'
import { DEFAULT_UI_SETTINGS } from '../shared/ui-settings.ts'
import {
  type BadgePresentation,
  computeBadgePresentation,
  ElectronBadgePresenter,
} from './badge-presenter.ts'

export interface DecisionNotificationsDeps {
  platform: NodeJS.Platform
  getSnapshot: () => Promise<StudioSnapshot>
  getUiSettings: () => Promise<UiSettings>
  listReports: (taskId: string) => Promise<{ items?: UserReport[] }>
  getMainWindow: () => BaseWindow | null
  focusMainWindow: () => WebContentsView | null
  isUnfocused: () => boolean
  showNotification?: (title: string, body: string, onClick: () => void) => void
  presentBadge?: (presentation: BadgePresentation) => void
  now?: () => number
}

const MAX_SEEN_REPORT_IDS = 256
const REPORT_FRESHNESS_MS = 15_000

const defaultShowNotification = (title: string, body: string, onClick: () => void) => {
  if (!Notification.isSupported()) return
  try {
    const notification = new Notification({ title, body, silent: false })
    notification.on('click', onClick)
    notification.show()
  } catch {
    // OS notification permission denied or unavailable: skip silently.
  }
}

export class DecisionNotificationsController {
  private readonly tracker = new DecisionAttentionTracker()
  private readonly coalescer: NotificationCoalescer
  private readonly presenter: ElectronBadgePresenter
  private settings: UiSettings = DEFAULT_UI_SETTINGS
  private readonly bufferedEvents: StudioEvent[] = []
  private readonly seenReportIds = new Set<string>()
  private readonly latestReportByTask = new Map<string, { id: string; created_at: number }>()
  private readonly reportRequestSeq = new Map<string, number>()
  private startedAt: number
  private previousBadgeCount = 0
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private startPromise: Promise<void> | null = null
  private disposed = false

  constructor(private readonly deps: DecisionNotificationsDeps) {
    this.startedAt = this.now()
    this.presenter = new ElectronBadgePresenter(deps.getMainWindow)
    this.coalescer = new NotificationCoalescer((items) => this.flushBatch(items))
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
      if (event.type !== 'daemon' && event.type !== 'recovery') this.bufferedEvents.push(event)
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
    this.presenter.reset()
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
    if (this.deps.presentBadge) this.deps.presentBadge(presentation)
    else this.presenter.apply(presentation)
  }

  private scheduleGraceTimer(nextDueAt: number | null): void {
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
    if (nextDueAt === null || this.disposed) return
    const delay = Math.max(20, nextDueAt - this.now())
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null
      if (!this.disposed) this.processEvaluation(this.tracker.tick(this.now()))
    }, delay)
  }

  private flushBatch(items: NotificationBatchItem[]): void {
    if (this.disposed || !this.deps.isUnfocused() || !this.settings.desktop_notifications) return
    const { title, body } = formatNotificationBatch(items)
    const show = this.deps.showNotification ?? defaultShowNotification
    show(title, body, () => this.navigateFromBatch(items))
  }

  private navigateFromBatch(items: NotificationBatchItem[]): void {
    const target = pickNotificationTarget(items, (nodeId) => this.tracker.isAttentionActive(nodeId))
    const view = this.deps.focusMainWindow()
    this.handleWindowFocus(true)
    if (!target || !view || view.webContents.isDestroyed()) return
    const send = () => {
      if (!view.webContents.isDestroyed()) view.webContents.send(IPC.NOTIFICATION_NAVIGATE, target)
    }
    if (view.webContents.isLoading()) view.webContents.once('did-finish-load', send)
    else send()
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
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
  }
}

export const createDecisionNotifications = (
  deps: DecisionNotificationsDeps
): DecisionNotificationsController => new DecisionNotificationsController(deps)
