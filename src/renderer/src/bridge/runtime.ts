import type { NotificationNavigatePayload } from '../../../shared/types.ts'
import type { StudioHostBridge, Unsubscribe } from './host-bridge.ts'

let activeBridge: StudioHostBridge | null = null
let reconnectSubscriber: ((callback: () => void) => Unsubscribe) | null = null
let navigateDispatcher: ((target: NotificationNavigatePayload) => void) | null = null

export const isTauriRuntime = (
  target: Record<string, unknown> | undefined = typeof window === 'undefined'
    ? undefined
    : (window as unknown as Record<string, unknown>)
): boolean => Boolean(target && '__TAURI_INTERNALS__' in target)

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

/**
 * Fires after the renderer's direct Kernel WebSocket reconnects (Tauri only). Electron Main owns
 * reconnection, so this never fires under the Electron bridge and is a no-op subscription.
 */
export const onKernelReconnect = (callback: () => void): Unsubscribe => {
  if (!reconnectSubscriber) return () => undefined
  return reconnectSubscriber(callback)
}

/**
 * Routes a lazily resolved `{ batchId }` notification click into the single UI navigation channel
 * (`api.onNotificationNavigate`). No-op on Electron, where Main dispatches payloads directly.
 */
export const dispatchNotificationNavigate = (target: NotificationNavigatePayload): void => {
  navigateDispatcher?.(target)
}

/** macOS Tauri menu owns `CmdOrCtrl+,` (Command on macOS) and emits `host://open-settings`; Win/Linux Tauri have no menu. */
export const shouldDeferSettingsShortcutToNativeMenu = (
  tauri: boolean,
  platform: string | undefined
): boolean => tauri && platform === 'darwin'

export interface SettingsShortcutEventLike {
  key?: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
}

/**
 * Renderer capture policy for Cmd/Ctrl+, (xterm's textarea stops bubble-phase keydown). When the Tauri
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

export const shouldRenderTauriWindowControls = (
  kind: string | undefined,
  platform: string | undefined
): boolean => kind === 'tauri' && platform === 'win32'
