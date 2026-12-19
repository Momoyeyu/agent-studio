import { type BaseWindow, Notification, type WebContentsView } from 'electron'
import { IPC } from '../shared/ipc.ts'
import type { BadgePresentation } from '../shared/notifications/badge-presentation.ts'
import { DecisionNotificationsCore } from '../shared/notifications/decision-notifications-core.ts'
import type {
  NotificationNavigatePayload,
  StudioEvent,
  StudioSnapshot,
  UiSettings,
  UserReport,
} from '../shared/types.ts'
import { ElectronBadgePresenter } from './badge-presenter.ts'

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

/**
 * Thin Electron Main adapter over `DecisionNotificationsCore` (src/shared/notifications/).
 * Main keeps owning notifications on Electron so macOS window close (which destroys the
 * WebContentsView) never stops notifications or badge updates.
 */
export class DecisionNotificationsController {
  private readonly presenter: ElectronBadgePresenter
  private readonly core: DecisionNotificationsCore

  constructor(private readonly deps: DecisionNotificationsDeps) {
    this.presenter = new ElectronBadgePresenter(deps.getMainWindow)
    this.core = new DecisionNotificationsCore({
      platform: deps.platform,
      getSnapshot: deps.getSnapshot,
      getUiSettings: deps.getUiSettings,
      listReports: deps.listReports,
      isUnfocused: deps.isUnfocused,
      showNotification: ({ title, body }, onClick) => {
        const show = deps.showNotification ?? defaultShowNotification
        show(title, body, onClick)
      },
      presentBadge: (presentation) => {
        if (deps.presentBadge) deps.presentBadge(presentation)
        else this.presenter.apply(presentation)
      },
      resetBadgePresentation: () => this.presenter.reset(),
      onNavigate: (target) => this.navigate(target),
      now: deps.now,
    })
  }

  start(): Promise<void> {
    return this.core.start()
  }

  rehydrate(): Promise<void> {
    return this.core.rehydrate()
  }

  handleEvent(event: StudioEvent): void {
    this.core.handleEvent(event)
  }

  updateUiSettings(next: UiSettings): void {
    this.core.updateUiSettings(next)
  }

  handleWindowFocus(focused: boolean): void {
    this.core.handleWindowFocus(focused)
  }

  refreshWindowChrome(): void {
    this.core.refreshWindowChrome()
  }

  dispose(): void {
    this.core.dispose()
  }

  private navigate(target: NotificationNavigatePayload | null): void {
    const view = this.deps.focusMainWindow()
    this.core.handleWindowFocus(true)
    if (!target || !view || view.webContents.isDestroyed()) return
    const send = () => {
      if (!view.webContents.isDestroyed()) view.webContents.send(IPC.NOTIFICATION_NAVIGATE, target)
    }
    if (view.webContents.isLoading()) view.webContents.once('did-finish-load', send)
    else send()
  }
}

export const createDecisionNotifications = (
  deps: DecisionNotificationsDeps
): DecisionNotificationsController => new DecisionNotificationsController(deps)
