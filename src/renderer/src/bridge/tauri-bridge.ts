import type { BadgePresentation } from '../../../shared/notifications/badge-presentation.ts'
import type { UiSettings } from '../../../shared/types.ts'
import type {
  AgentStudioBridge,
  HostNotificationClick,
  HostNotificationRequest,
  HostPlatform,
  StudioHostBridge,
  Unsubscribe,
} from './host-bridge.ts'

export type TauriUnlisten = () => void
export type TauriListen<T> = (handler: (payload: T) => void) => Promise<TauriUnlisten>

/**
 * Converts Tauri `listen()`'s `Promise<UnlistenFn>` into the synchronous `() => void` contract of
 * `window.agentStudio.on*`. Unsubscribing before the promise settles runs the unlisten on arrival.
 */
export const wrapAsyncUnlisten = (subscribe: () => Promise<TauriUnlisten>): Unsubscribe => {
  let cancelled = false
  let unlisten: TauriUnlisten | null = null
  let pending: Promise<TauriUnlisten>
  try {
    pending = subscribe()
  } catch {
    return () => undefined
  }
  void pending
    .then(
      (fn) => {
        if (cancelled) fn()
        else unlisten = fn
      },
      () => undefined
    )
    .catch(() => undefined)
  return () => {
    cancelled = true
    const fn = unlisten
    unlisten = null
    try {
      fn?.()
    } catch {
      // Host listener teardown failures must not break renderer cleanup.
    }
  }
}

export const detectHostPlatformFromUserAgent = (userAgent: string): HostPlatform => {
  if (/windows/i.test(userAgent)) return 'win32'
  if (/mac os x|macintosh|iphone|ipad|ipod/i.test(userAgent)) return 'darwin'
  return 'linux'
}

/**
 * Wave 2 (T4) injection point. T4 supplies `@tauri-apps/api` bindings and the direct HTTP/WS kernel
 * client (`api`) here; Wave 1 does not import any Tauri JS API.
 */
export interface TauriBridgeTransport {
  platform: HostPlatform
  api: AgentStudioBridge
  showNotification: (request: HostNotificationRequest) => void
  presentBadge: (presentation: BadgePresentation) => void
  focusMainWindow: () => void
  listenNotificationClick: TauriListen<HostNotificationClick>
  listenWindowFocus: TauriListen<boolean>
  isUnfocused: () => boolean
  onUiSettingsChanged: (callback: (settings: UiSettings) => void) => Unsubscribe
}

export const createTauriBridge = (transport: TauriBridgeTransport): StudioHostBridge => ({
  kind: 'tauri',
  platform: transport.platform,
  api: transport.api,
  notifications: {
    showNotification: transport.showNotification,
    presentBadge: transport.presentBadge,
    focusMainWindow: transport.focusMainWindow,
    onNotificationClick: (callback) =>
      wrapAsyncUnlisten(() => transport.listenNotificationClick(callback)),
    onWindowFocusChange: (callback) =>
      wrapAsyncUnlisten(() => transport.listenWindowFocus(callback)),
    isUnfocused: transport.isUnfocused,
    onUiSettingsChanged: transport.onUiSettingsChanged,
  },
})
