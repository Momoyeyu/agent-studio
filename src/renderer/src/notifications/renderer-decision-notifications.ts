import type { NotificationBatchContent } from '../../../shared/notification-batch.ts'
import { DecisionNotificationsCore } from '../../../shared/notifications/decision-notifications-core.ts'
import {
  type NotificationClock,
  type NotificationTimers,
  systemNotificationTimers,
} from '../../../shared/notifications/ports.ts'
import type { NotificationNavigatePayload, StudioEvent, UiSettings } from '../../../shared/types.ts'
import type {
  HostNotificationClick,
  HostNotificationPorts,
  StudioHostBridge,
  Unsubscribe,
} from '../bridge/host-bridge.ts'

const MAX_PENDING_BATCHES = 64
const MAX_BUFFERED_EVENTS = 512
const HYDRATION_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 15_000]

let fallbackBatchSeq = 0

const defaultBatchId = (): string => {
  const uuid = globalThis.crypto?.randomUUID?.()
  if (uuid) return uuid
  fallbackBatchSeq += 1
  return `batch-${Date.now().toString(36)}-${fallbackBatchSeq}`
}

const safeCall = (fn: () => void): void => {
  try {
    fn()
  } catch {
    // Host teardown / IPC failures must not break renderer lifecycle cleanup.
  }
}

export interface RendererDecisionNotificationsOptions {
  now?: NotificationClock
  timers?: NotificationTimers
  createBatchId?: () => string
  /** Targets resolved lazily from `batchId`-only clicks; payload clicks arrive via `api.onNotificationNavigate`. */
  onNavigate?: (target: NotificationNavigatePayload) => void
  hydrationRetryDelaysMs?: readonly number[]
}

/**
 * Renderer-side notification controller built on the shared `DecisionNotificationsCore`.
 * Active only when the host bridge exposes native notification ports (Tauri); on Electron it stays
 * completely inert (no snapshot fetch, no subscriptions, no notifications) because Main owns them.
 */
export class RendererDecisionNotificationsController {
  private readonly timers: NotificationTimers
  private readonly pendingBatches = new Map<string, () => void>()
  private readonly navigateListeners = new Set<(target: NotificationNavigatePayload) => void>()
  private readonly unsubscribers: Unsubscribe[] = []
  private core: DecisionNotificationsCore | null = null
  private startPromise: Promise<void> | null = null
  private retryTimer: unknown = null
  private kernelBootId: string | null = null
  private disposed = false

  constructor(
    private readonly bridge: StudioHostBridge,
    private readonly options: RendererDecisionNotificationsOptions = {}
  ) {
    this.timers = options.timers ?? systemNotificationTimers
    if (options.onNavigate) this.navigateListeners.add(options.onNavigate)
  }

  get active(): boolean {
    return this.bridge.notifications !== null
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (!this.startPromise) this.startPromise = this.activate()
    return this.startPromise
  }

  private track(subscribe: () => Unsubscribe): void {
    const unsubscribe = subscribe()
    if (this.disposed) safeCall(unsubscribe)
    else this.unsubscribers.push(unsubscribe)
  }

  private async activate(): Promise<void> {
    const ports = this.bridge.notifications
    if (!ports) return
    const core = new DecisionNotificationsCore({
      platform: this.bridge.platform,
      getSnapshot: async () => {
        const snapshot = await this.bridge.api.getSnapshot()
        if (typeof snapshot.kernel_boot_id === 'string') this.kernelBootId = snapshot.kernel_boot_id
        return snapshot
      },
      getUiSettings: () => this.bridge.api.getUiSettings(),
      listReports: (taskId) => this.bridge.api.listReports(taskId),
      isUnfocused: ports.isUnfocused,
      showNotification: (content, onClick) => this.showBatch(ports, content, onClick),
      presentBadge: (presentation) => safeCall(() => ports.presentBadge(presentation)),
      onNavigate: (target) => this.emitNavigate(target),
      now: this.options.now,
      timers: this.timers,
      maxBufferedEvents: MAX_BUFFERED_EVENTS,
    })
    this.core = core
    try {
      this.track(() => this.bridge.api.onEvent((event) => this.handleBridgeEvent(core, event)))
      this.track(() => ports.onWindowFocusChange((focused) => core.handleWindowFocus(focused)))
      this.track(() => ports.onUiSettingsChanged((settings) => core.updateUiSettings(settings)))
      this.track(() => ports.onNotificationClick((click) => this.handleHostClick(ports, click)))
    } catch (err) {
      this.dispose()
      throw err
    }
    await core.start()
    if (!this.disposed && !core.isHydrated) this.scheduleHydrationRetry(0)
  }

  private handleBridgeEvent(core: DecisionNotificationsCore, event: StudioEvent): void {
    if (event.type === 'terminal' && typeof event.boot_id === 'string' && event.boot_id) {
      const changed = this.kernelBootId !== null && this.kernelBootId !== event.boot_id
      this.kernelBootId = event.boot_id
      if (changed) void core.rehydrate().catch(() => undefined)
    }
    core.handleEvent(event)
  }

  private scheduleHydrationRetry(attempt: number): void {
    const delays = this.options.hydrationRetryDelaysMs ?? HYDRATION_RETRY_DELAYS_MS
    const delay = delays[attempt]
    if (this.disposed || delay === undefined) return
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null
      const core = this.core
      if (this.disposed || !core) return
      void core
        .rehydrate()
        .catch(() => undefined)
        .finally(() => {
          if (!this.disposed && !core.isHydrated) this.scheduleHydrationRetry(attempt + 1)
        })
    }, delay)
  }

  private nextBatchId(): string {
    return this.options.createBatchId ? this.options.createBatchId() : defaultBatchId()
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
    safeCall(() => ports.showNotification({ batchId, title: content.title, body: content.body }))
  }

  private handleHostClick(ports: HostNotificationPorts, click: HostNotificationClick): void {
    if (this.disposed) return
    safeCall(() => ports.focusMainWindow())
    this.core?.handleWindowFocus(true)
    if (!click.batchId) return
    const onClick = this.pendingBatches.get(click.batchId)
    if (!onClick) return
    this.pendingBatches.delete(click.batchId)
    onClick()
  }

  private emitNavigate(target: NotificationNavigatePayload | null): void {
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
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const core = this.core
    this.core = null
    core?.dispose()
    this.pendingBatches.clear()
    this.navigateListeners.clear()
    for (const unsubscribe of this.unsubscribers.splice(0)) safeCall(unsubscribe)
  }
}

/** Mounts the renderer controller and returns its cleanup; a no-op on Electron bridges. */
export const startRendererDecisionNotifications = (
  bridge: StudioHostBridge,
  options?: RendererDecisionNotificationsOptions
): Unsubscribe => {
  const controller = new RendererDecisionNotificationsController(bridge, options)
  void controller.start().catch(() => undefined)
  return () => controller.dispose()
}
