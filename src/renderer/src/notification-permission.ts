import {
  loadDefaultTauriHost,
  type NotificationPermissionState,
  type TauriHost,
} from './bridge/tauri-host.ts'

export type NotificationPermissionHost = Pick<
  TauriHost,
  'getNotificationPermission' | 'requestNotificationPermission'
>

export type NotificationPermissionHostLoader = () => Promise<NotificationPermissionHost>

export const shouldShowNotificationPermissionHint = (
  permission: NotificationPermissionState | null
): boolean => permission !== null && permission !== 'granted'

let requestedThisSession = false
let inflightRequest: Promise<NotificationPermissionState> | null = null

const requestOnce = (host: NotificationPermissionHost): Promise<NotificationPermissionState> => {
  if (inflightRequest) return inflightRequest
  if (requestedThisSession) return host.getNotificationPermission()
  requestedThisSession = true
  inflightRequest = host.requestNotificationPermission().finally(() => {
    inflightRequest = null
  })
  return inflightRequest
}

export const ensureNotificationPermission = async (
  desktopNotificationsEnabled: boolean,
  loadHost: NotificationPermissionHostLoader = loadDefaultTauriHost
): Promise<NotificationPermissionState> => {
  if (inflightRequest) return inflightRequest
  let host: NotificationPermissionHost
  let current: NotificationPermissionState
  try {
    host = await loadHost()
    current = await host.getNotificationPermission()
  } catch {
    return 'default'
  }
  if (!desktopNotificationsEnabled || current !== 'default') return current
  return requestOnce(host)
}
