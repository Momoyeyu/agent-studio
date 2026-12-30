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

export const onKernelReconnect = (callback: () => void): Unsubscribe => {
  if (!reconnectSubscriber) return () => undefined
  return reconnectSubscriber(callback)
}

export const dispatchNotificationNavigate = (target: NotificationNavigatePayload): void => {
  navigateDispatcher?.(target)
}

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
