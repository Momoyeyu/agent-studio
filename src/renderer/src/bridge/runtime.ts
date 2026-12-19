import type { NotificationNavigatePayload } from '../../../shared/types.ts'
import type { StudioHostBridge, Unsubscribe } from './host-bridge.ts'

let activeBridge: StudioHostBridge | null = null
let reconnectSubscriber: ((callback: () => void) => Unsubscribe) | null = null
let navigateDispatcher: ((target: NotificationNavigatePayload) => void) | null = null

export const setHostBridge = (
  bridge: StudioHostBridge,
  onReconnect?: (callback: () => void) => Unsubscribe,
  dispatchNavigate?: (target: NotificationNavigatePayload) => void
): void => {
  activeBridge = bridge
  reconnectSubscriber = onReconnect ?? null
  navigateDispatcher = dispatchNavigate ?? null
}

export const getHostBridge = (): StudioHostBridge => {
  if (!activeBridge) throw new Error('Host bridge is not initialized yet')
  return activeBridge
}

export const getHostBridgeOrNull = (): StudioHostBridge | null => activeBridge

/** Fires after the renderer's direct Kernel WebSocket reconnects (no-op before bridge install). */
export const onKernelReconnect = (callback: () => void): Unsubscribe => {
  if (!reconnectSubscriber) return () => undefined
  return reconnectSubscriber(callback)
}

/**
 * Routes a lazily resolved `{ batchId }` notification click into the single UI navigation channel
 * (`api.onNotificationNavigate`).
 */
export const dispatchNotificationNavigate = (target: NotificationNavigatePayload): void => {
  navigateDispatcher?.(target)
}

/** The macOS native menu owns `CmdOrCtrl+,` (Command on macOS) and emits `host://open-settings`; Win/Linux have no menu. */
export const shouldDeferSettingsShortcutToNativeMenu = (platform: string | undefined): boolean =>
  platform === 'darwin'

export interface SettingsShortcutEventLike {
  key?: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

/**
 * Renderer capture policy for Cmd/Ctrl+, (xterm's textarea stops bubble-phase keydown). When the
 * macOS menu owns Cmd+, (`deferCmdToNativeMenu`), only Cmd+, is skipped to avoid a double toggle;
 * Ctrl+, is not bound by the macOS menu and stays captured by the renderer.
 */
export const shouldCaptureSettingsShortcut = (
  event: SettingsShortcutEventLike,
  deferCmdToNativeMenu: boolean
): boolean => {
  if (event.altKey || event.shiftKey) return false
  if (event.key !== ',' && event.code !== 'Comma') return false
  if (event.metaKey) return !deferCmdToNativeMenu
  return Boolean(event.ctrlKey)
}

export const shouldRenderTauriWindowControls = (platform: string | undefined): boolean =>
  platform === 'win32'
