import { classifyExternalUrl } from '../../../shared/ipc.ts'
import type { BadgePresentation } from '../../../shared/notifications/badge-presentation.ts'
import type {
  AppInfo,
  ClipboardImageResult,
  NotificationNavigatePayload,
} from '../../../shared/types.ts'
import type { HostNotificationClick, HostNotificationRequest } from './host-bridge.ts'

export type TauriInvoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>
export type TauriEventListen = <T>(
  event: string,
  handler: (event: { payload: T }) => void
) => Promise<() => void>

export type KernelBootErrorCode =
  | 'node_not_found'
  | 'kernel_locked'
  | 'ready_timeout'
  | 'spawn_failed'

export interface KernelInfo {
  url: string
  token: string
}

export interface KernelBootError {
  code: KernelBootErrorCode
  message: string
}

export type NotificationPermissionState = 'granted' | 'denied' | 'default'

const BOOT_ERROR_CODES = new Set<KernelBootErrorCode>([
  'node_not_found',
  'kernel_locked',
  'ready_timeout',
  'spawn_failed',
])

/** Tauri rejects `invoke` with the deserialized plain object `{ code, message }`, not an `Error`. */
export const parseKernelBootError = (err: unknown): KernelBootError => {
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>
    const code = record.code
    const message = record.message
    if (typeof code === 'string' && BOOT_ERROR_CODES.has(code as KernelBootErrorCode)) {
      return {
        code: code as KernelBootErrorCode,
        message: typeof message === 'string' && message ? message : code,
      }
    }
  }
  return {
    code: 'spawn_failed',
    message: err instanceof Error ? err.message : String(err ?? 'Kernel failed to start'),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object'

/** Accepts both frozen §2.9 `NotificationNavigatePayload` and legacy `{ batchId }` (or both). */
export const normalizeNotificationClick = (raw: unknown): HostNotificationClick | null => {
  if (!isRecord(raw)) return null
  const batchId = typeof raw.batchId === 'string' && raw.batchId ? raw.batchId : undefined
  const { project_id, task_id, node_id } = raw
  if (
    typeof project_id === 'string' &&
    typeof task_id === 'string' &&
    typeof node_id === 'string'
  ) {
    const payload: NotificationNavigatePayload = { project_id, task_id, node_id }
    return batchId ? { payload, batchId } : { payload }
  }
  return batchId ? { batchId } : null
}

const normalizePermission = (value: unknown): NotificationPermissionState =>
  value === 'granted' || value === 'denied' ? value : 'default'

const swallow = (promise: Promise<unknown>): void => {
  void promise.catch(() => undefined)
}

const createShellHostCommands = (invoke: TauriInvoke) => ({
  showNotification: (request: HostNotificationRequest) => {
    swallow(
      invoke('host_show_notification', {
        batchId: request.batchId,
        title: request.title,
        body: request.body,
        ...(request.payload ? { payload: request.payload } : {}),
      })
    )
  },
  presentBadge: (presentation: BadgePresentation) => {
    swallow(
      invoke('host_present_badge', {
        badgeCount: presentation.badgeCount,
        badgeText: presentation.badgeText,
        title: presentation.title,
        bounce: presentation.bounce,
        flash: presentation.flash,
      })
    )
  },
  reportWindowFocus: (focused: boolean, visible: boolean) => {
    swallow(
      invoke('host_report_window_focus', {
        focused: typeof focused === 'boolean' ? focused : null,
        visible: typeof visible === 'boolean' ? visible : null,
      })
    )
  },
  syncTheme: async (theme: 'dark' | 'light'): Promise<void> => {
    await invoke('host_sync_theme', { theme }).then(
      () => undefined,
      () => undefined
    )
  },
  windowMinimize: () => swallow(invoke('host_window_minimize')),
  windowToggleMaximize: () => swallow(invoke('host_window_toggle_maximize')),
  windowClose: () => swallow(invoke('host_window_close')),
})

export const createTauriHost = (invoke: TauriInvoke, listen: TauriEventListen) => ({
  getKernelInfo: () => invoke<KernelInfo>('host_get_kernel_info'),
  getAppInfo: () => invoke<AppInfo>('host_get_app_info'),
  pickDirectory: async (input?: { title?: string; defaultPath?: string }) => {
    try {
      const result = await invoke<{ canceled: boolean; path?: string | null }>(
        'host_pick_directory',
        { title: input?.title ?? null, defaultPath: input?.defaultPath ?? null }
      )
      return !result.canceled && result.path
        ? { canceled: false, path: result.path }
        : { canceled: true }
    } catch {
      return { canceled: true }
    }
  },
  openPath: async (path: string): Promise<string> => {
    try {
      return (await invoke<string>('host_open_path', { path })) ?? ''
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  },
  openExternal: async (url: string): Promise<boolean> => {
    const target = classifyExternalUrl(url)
    if (!target) return false
    try {
      return (await invoke<boolean>('host_open_external', { url: target.url })) === true
    } catch {
      return false
    }
  },
  readClipboardImage: async (input?: { taskId?: string | null }): Promise<ClipboardImageResult> => {
    try {
      return await invoke<ClipboardImageResult>('host_read_clipboard_image', {
        taskId: input?.taskId ?? null,
      })
    } catch {
      return { hasImage: false }
    }
  },
  previewClipboardImage: async (input: { filePath: string }) => {
    try {
      const result = await invoke<{ dataUrl: string | null }>('host_preview_clipboard_image', {
        filePath: input.filePath,
      })
      return { dataUrl: result?.dataUrl ?? null }
    } catch {
      return { dataUrl: null }
    }
  },
  releaseClipboardImage: async (input: { filePath: string }): Promise<boolean> => {
    try {
      return (
        (await invoke<boolean>('host_release_clipboard_image', {
          filePath: input.filePath,
        })) === true
      )
    } catch {
      return false
    }
  },
  ...createShellHostCommands(invoke),
  getNotificationPermission: async (): Promise<NotificationPermissionState> => {
    try {
      return normalizePermission(await invoke<unknown>('host_get_notification_permission'))
    } catch {
      return normalizePermission(
        typeof window !== 'undefined' ? window.Notification?.permission : undefined
      )
    }
  },
  listenOpenSettings: (handler: () => void) =>
    listen<unknown>('host://open-settings', () => handler()),
  listenNotificationNavigate: (handler: (click: HostNotificationClick) => void) =>
    listen<unknown>('host://notification-navigate', (event) => {
      const click = normalizeNotificationClick(event.payload)
      if (click) handler(click)
    }),
})

export type TauriHost = ReturnType<typeof createTauriHost>

/** Lazy-loads `@tauri-apps/api` only inside the Tauri runtime so Electron bundles stay untouched. */
export const loadDefaultTauriHost = async (): Promise<TauriHost> => {
  const [{ invoke }, { listen }] = await Promise.all([
    import('@tauri-apps/api/core'),
    import('@tauri-apps/api/event'),
  ])
  return createTauriHost(
    (command, args) => invoke(command, args),
    (event, handler) => listen(event, handler)
  )
}
