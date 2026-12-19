import type { NotificationBatchContent } from '../notification-batch.ts'
import type {
  NotificationNavigatePayload,
  StudioSnapshot,
  UiSettings,
  UserReport,
} from '../types.ts'
import type { BadgePlatform, BadgePresentation } from './badge-presentation.ts'

export type NotificationClock = () => number

export interface NotificationTimers {
  setTimeout: (callback: () => void, delayMs: number) => unknown
  clearTimeout: (handle: unknown) => void
}

// Reads globals at call time so host fake timers (e.g. Vitest) still apply when no port is injected.
export const systemNotificationTimers: NotificationTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * `fallbackTarget` is the best-known target at show time. Shells that persist `batchId → payload`
 * (Tauri) use it only when a click outlives the WebView; live clicks still re-pick lazily via `onClick`.
 * Electron Main ignores it.
 */
export type ShowNotificationPort = (
  content: NotificationBatchContent,
  onClick: () => void,
  fallbackTarget?: NotificationNavigatePayload
) => void
export type PresentBadgePort = (presentation: BadgePresentation) => void
export type WindowFocusPort = () => boolean
export type NotificationNavigatePort = (target: NotificationNavigatePayload | null) => void

export interface DecisionNotificationsCoreDeps {
  platform: BadgePlatform
  getSnapshot: () => Promise<StudioSnapshot>
  getUiSettings: () => Promise<UiSettings>
  listReports: (taskId: string) => Promise<{ items?: UserReport[] }>
  isUnfocused: WindowFocusPort
  showNotification: ShowNotificationPort
  presentBadge: PresentBadgePort
  resetBadgePresentation?: () => void
  onNavigate: NotificationNavigatePort
  now?: NotificationClock
  timers?: NotificationTimers
  coalesceWindowMs?: number
  /** Cap pre-hydration buffered events (default: unbounded, matching Electron Main). */
  maxBufferedEvents?: number
}
