import type { AgentStudioBridge as PreloadAgentStudioBridge } from '../../../preload/index.ts'
import type { BadgePresentation } from '../../../shared/notifications/badge-presentation.ts'
import type { NotificationNavigatePayload, UiSettings } from '../../../shared/types.ts'

/**
 * The 67-member `window.agentStudio` surface (`02-agent-studio-bridge.d.ts`) plus optional
 * host-only capabilities. `readClipboardText` is provided by the Tauri host (WKWebView rejects
 * `navigator.clipboard.readText()`); Electron preload stays unchanged and omits it.
 */
export type AgentStudioBridge = PreloadAgentStudioBridge & {
  readClipboardText?: () => Promise<string>
}

export type BridgeKind = 'electron' | 'tauri'

/** Sync host platform exposed to renderer code (matches `api.platform` on supported desktop OSes). */
export type HostPlatform = 'darwin' | 'win32' | 'linux'

export type Unsubscribe = () => void

export interface HostNotificationRequest {
  batchId: string
  title: string
  body: string
  /** Best-known target at show time; Tauri persists it so clicks after WebView recreation still navigate. */
  payload?: NotificationNavigatePayload
}

/**
 * Click event from the native shell. Frozen contract (`00-index.md` §2.9): Tauri emits
 * `host://notification-navigate` with `NotificationNavigatePayload`; `batchId` is also accepted so
 * a host that only echoes `host_show_notification.batchId` still resolves the target at click time.
 */
export interface HostNotificationClick {
  payload?: NotificationNavigatePayload
  batchId?: string
}

/**
 * Native shell ports used when the Renderer owns notification rules (Tauri, where macOS close hides
 * the WebView instead of destroying it). `null` on Electron, where Main owns notifications.
 *
 * Wave 2 (T4) adapter contract:
 * - `void` ports must swallow IPC rejections internally; `presentBadge` dedupes `flash` (`null` = no
 *   change), handles `badgeText === '99+'` (`badgeCount === 0`), and updates the native window title.
 * - Single UI navigation channel: payload clicks are delivered once via `api.onNotificationNavigate`
 *   (`host://notification-navigate` with `NotificationNavigatePayload`, §2.9); `onNotificationClick`
 *   only tells the controller to focus the window and sync focus state. Emit `{ batchId }` without
 *   `payload` only if the host cannot resolve the payload, in which case the controller resolves the
 *   target lazily at click time and emits it on `controller.onNavigate`.
 * - `onWindowFocusChange(true)` means focused AND visible (it cancels pending notification batches).
 * - `onUiSettingsChanged` must fire after `api.updateUiSettings` succeeds.
 */
export interface HostNotificationPorts {
  showNotification: (request: HostNotificationRequest) => void
  presentBadge: (presentation: BadgePresentation) => void
  focusMainWindow: () => void
  onNotificationClick: (callback: (click: HostNotificationClick) => void) => Unsubscribe
  onWindowFocusChange: (callback: (focusedAndVisible: boolean) => void) => Unsubscribe
  isUnfocused: () => boolean
  onUiSettingsChanged: (callback: (settings: UiSettings) => void) => Unsubscribe
}

export interface StudioHostBridge {
  readonly kind: BridgeKind
  readonly platform: HostPlatform
  /** 67-member `window.agentStudio` surface (`02-agent-studio-bridge.d.ts`) + optional host capabilities. */
  readonly api: AgentStudioBridge
  readonly notifications: HostNotificationPorts | null
}
