import type { NotificationBatchContent } from '../../../shared/notification-batch.ts'
import { DecisionNotificationsCore } from '../../../shared/notifications/decision-notifications-core.ts'
import type { NotificationClock, NotificationTimers } from '../../../shared/notifications/ports.ts'
import type { NotificationNavigatePayload, UiSettings } from '../../../shared/types.ts'
import type {
  HostNotificationClick,
  HostNotificationPorts,
  StudioHostBridge,
  Unsubscribe,
} from '../bridge/host-bridge.ts'

const MAX_PENDING_BATCHES = 64

export interface RendererDecisionNotificationsOptions {
  now?: NotificationClock
  timers?: NotificationTimers
  createBatchId?: () => string
}

/**
 * Renderer-side notification controller built on the shared `DecisionNotificationsCore`.
 * Active only when the host bridge exposes native notification ports (Tauri); on Electron it stays
 * completely inert (no snapshot fetch, no subscriptions, no notifications) because Main owns them.
 */
export class RendererDecisionNotificationsController {
  private readonly pendingBatches = new Map<string, () => void>()
  private readonly navigateListeners = new Set<(target: NotificationNavigatePayload) => void>()
  private readonly unsubscribers: Unsubscribe[] = []
  private core: DecisionNotificationsCore | null = null
  private startPromise: Promise<void> | null = null
  private batchSeq = 0
  private disposed = false

  constructor(
    private readonly bridge: StudioHostBridge,
    private readonly options: RendererDecisionNotificationsOptions = {}
  ) {}

  get active(): boolean {
    return this.bridge.notifications !== null
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (!this.startPromise) this.startPromise = this.activate()
    return this.startPromise
  }

  private async activate(): Promise<void> {
    const ports = this.bridge.notifications
    if (!ports) return
    const core = new DecisionNotificationsCore({
      platform: this.bridge.platform,
      getSnapshot: () => this.bridge.api.getSnapshot(),
      getUiSettings: () => this.bridge.api.getUiSettings(),
      listReports: (taskId) => this.bridge.api.listReports(taskId),
      isUnfocused: ports.isUnfocused,
      showNotification: (content, onClick) => this.showBatch(ports, content, onClick),
      presentBadge: (presentation) => ports.presentBadge(presentation),
      onNavigate: (target) => this.handleNavigate(ports, target),
      now: this.options.now,
      timers: this.options.timers,
    })
    this.core = core
    this.unsubscribers.push(
      this.bridge.api.onEvent((event) => core.handleEvent(event)),
      ports.onWindowFocusChange((focused) => core.handleWindowFocus(focused)),
      ports.onUiSettingsChanged((settings) => core.updateUiSettings(settings)),
      ports.onNotificationClick((click) => this.handleHostClick(ports, click))
    )
    if (this.disposed) {
      this.dispose()
      return
    }
    await core.start()
  }

  private nextBatchId(): string {
    if (this.options.createBatchId) return this.options.createBatchId()
    this.batchSeq += 1
    return `batch-${this.batchSeq}`
  }

  private showBatch(
    ports: HostNotificationPorts,
    content: NotificationBatchContent,
    onClick: () => void
  ): void {
    const batchId = this.nextBatchId()
    this.pendingBatches.delete(batchId)
    this.pendingBatches.set(batchId, onClick)
    while (this.pendingBatches.size > MAX_PENDING_BATCHES) {
      const oldest = this.pendingBatches.keys().next().value
      if (oldest === undefined) break
      this.pendingBatches.delete(oldest)
    }
    ports.showNotification({ batchId, title: content.title, body: content.body })
  }

  private handleHostClick(ports: HostNotificationPorts, click: HostNotificationClick): void {
    if (this.disposed) return
    const onClick = click.batchId ? this.pendingBatches.get(click.batchId) : undefined
    if (click.batchId && onClick) {
      this.pendingBatches.delete(click.batchId)
      onClick()
      return
    }
    if (click.payload) this.handleNavigate(ports, click.payload)
  }

  private handleNavigate(
    ports: HostNotificationPorts,
    target: NotificationNavigatePayload | null
  ): void {
    ports.focusMainWindow()
    this.core?.handleWindowFocus(true)
    if (!target || this.disposed) return
    for (const listener of [...this.navigateListeners]) listener(target)
  }

  onNavigate(listener: (target: NotificationNavigatePayload) => void): Unsubscribe {
    this.navigateListeners.add(listener)
    return () => {
      this.navigateListeners.delete(listener)
    }
  }

  rehydrate(): Promise<void> {
    return this.core ? this.core.rehydrate() : Promise.resolve()
  }

  updateUiSettings(settings: UiSettings): void {
    this.core?.updateUiSettings(settings)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    this.pendingBatches.clear()
    this.navigateListeners.clear()
    this.core?.dispose()
    this.core = null
  }
}

/** Mounts the renderer controller and returns its cleanup; a no-op on Electron bridges. */
export const startRendererDecisionNotifications = (
  bridge: StudioHostBridge,
  options?: RendererDecisionNotificationsOptions
): Unsubscribe => {
  const controller = new RendererDecisionNotificationsController(bridge, options)
  void controller.start()
  return () => controller.dispose()
}
