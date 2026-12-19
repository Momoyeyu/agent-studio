import type { AgentStudioBridge } from '../../../preload/index.ts'
import type { BadgePresentation } from '../../../shared/notifications/badge-presentation.ts'
import type { NotificationNavigatePayload, UiSettings } from '../../../shared/types.ts'

export type { AgentStudioBridge }

export type BridgeKind = 'electron' | 'tauri'

/** Sync host platform exposed to renderer code (matches `api.platform` on supported desktop OSes). */
export type HostPlatform = 'darwin' | 'win32' | 'linux'

export type Unsubscribe = () => void

export interface HostNotificationRequest {
  batchId: string
  title: string
  body: string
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
  /** Exact 67-member `window.agentStudio` surface (`02-agent-studio-bridge.d.ts`). */
  readonly api: AgentStudioBridge
  readonly notifications: HostNotificationPorts | null
}
