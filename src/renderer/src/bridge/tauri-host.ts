import { classifyExternalUrl } from '../../../shared/ipc.ts'
import type { BadgePresentation } from '../../../shared/notifications/badge-presentation.ts'
import type {
  AppInfo,
  ClipboardImageResult,
  NotificationNavigatePayload,
} from '../../../shared/types.ts'
import type { HostNotificationClick, HostNotificationRequest } from './host-bridge.ts'
import { createVoiceCommands, listenVoiceState } from './tauri-voice.ts'

export { parseVoiceError } from './tauri-voice.ts'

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
  | 'backup_failed'
  | 'db_corrupt'
  | 'kernel_crash_loop'

export interface RestoredFromBackup {
  backup_file: string
  created_at: number
}

export interface KernelInfo {
  url: string
  token: string
  restored_from_backup?: RestoredFromBackup | null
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
  'backup_failed',
  'db_corrupt',
  'kernel_crash_loop',
])

const BOOT_ERROR_TITLES: Partial<Record<KernelBootErrorCode, string>> = {
  backup_failed: '备份失败，已停止启动',
  db_corrupt: '数据库损坏且无可用备份',
  kernel_crash_loop: '内核反复崩溃，已停止自动重启',
}

export const kernelBootErrorTitle = (code: string): string =>
  BOOT_ERROR_TITLES[code as KernelBootErrorCode] ?? '本地内核启动失败'

/** Retry action label on the boot-error screen: zh by default (matching boot-error copy), `en*` gets English. */
export const kernelBootRetryLabel = (locale?: string): string => {
  const tag = (locale ?? (typeof navigator === 'undefined' ? '' : navigator.language)).toLowerCase()
  return tag.startsWith('en') ? 'Retry' : '重试'
}

/** Tauri rejects `invoke` with the deserialized plain object `{ code, message }`, not an `Error`. */
export const parseKernelBootError = (err: unknown): KernelBootError => {
  if (isRecord(err)) {
    const code = typeof err.code === 'string' ? err.code : ''
    const message = typeof err.message === 'string' && err.message ? err.message : ''
    if (BOOT_ERROR_CODES.has(code as KernelBootErrorCode)) {
      return { code: code as KernelBootErrorCode, message: message || code }
    }
    if (message) return { code: 'spawn_failed', message }
  }
  return {
    code: 'spawn_failed',
    message: err instanceof Error ? err.message : String(err ?? 'Kernel failed to start'),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object'

/** Ready-line `restored_from_backup` (file name + epoch ms only); malformed/absent values yield null. */
export const normalizeRestoredFromBackup = (value: unknown): RestoredFromBackup | null => {
  if (!isRecord(value)) return null
  const { backup_file, created_at } = value
  if (typeof backup_file !== 'string' || !backup_file.trim()) return null
  if (typeof created_at !== 'number' || !Number.isFinite(created_at) || created_at <= 0) return null
  return { backup_file, created_at }
}

const pad2 = (value: number): string => String(value).padStart(2, '0')

const formatLocalTimestamp = (epochMs: number): string => {
  const d = new Date(epochMs)
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export const formatRestoredBackupToast = (
  info: RestoredFromBackup,
  formatTime: (epochMs: number) => string = formatLocalTimestamp
): string =>
  `检测到数据库异常，已自动从备份恢复：${info.backup_file}（备份时间 ${formatTime(info.created_at)}）`

const nonBlankString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null

/**
 * Accepts both frozen §2.9 `NotificationNavigatePayload` and legacy `{ batchId }` (or both).
 * `task_id`/`node_id` must be non-blank; missing or blank `project_id` (independent task) becomes `null`.
 */
export const normalizeNotificationClick = (raw: unknown): HostNotificationClick | null => {
  if (!isRecord(raw)) return null
  const batchId = typeof raw.batchId === 'string' && raw.batchId ? raw.batchId : undefined
  const taskId = nonBlankString(raw.task_id)
  const nodeId = nonBlankString(raw.node_id)
  if (taskId && nodeId) {
    const payload: NotificationNavigatePayload = {
      project_id: nonBlankString(raw.project_id),
      task_id: taskId,
      node_id: nodeId,
    }
    return batchId ? { payload, batchId } : { payload }
  }
  return batchId ? { batchId } : null
}

const normalizePermission = (value: unknown): NotificationPermissionState =>
  value === 'granted' || value === 'denied' ? value : 'default'

const webNotificationPermission = (): NotificationPermissionState =>
  normalizePermission(typeof window !== 'undefined' ? window.Notification?.permission : undefined)

const swallow = (promise: Promise<unknown>): void => {
  void promise.catch(() => undefined)
}

const createBadgePresenter = (invoke: TauriInvoke) => {
  let applied: BadgePresentation | null = null
  let sequence = 0
  let inflight = 0
  return ({ badgeCount, badgeText, title, bounce, flash }: BadgePresentation) => {
    if (
      !bounce &&
      flash !== true &&
      applied?.badgeCount === badgeCount &&
      applied.badgeText === badgeText &&
      applied.title === title &&
      applied.flash === flash
    ) {
      return
    }
    const request = ++sequence
    const args = { badgeCount, badgeText, title, bounce, flash }
    applied = null
    inflight += 1
    const finish = (success: boolean) => {
      inflight -= 1
      if (success && request === sequence && inflight === 0) applied = args
    }
    void invoke('host_present_badge', args).then(
      () => finish(true),
      () => finish(false)
    )
  }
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
  presentBadge: createBadgePresenter(invoke),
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

const createHostEventListeners = (listen: TauriEventListen) => ({
  listenOpenSettings: (handler: () => void) =>
    listen<unknown>('host://open-settings', () => handler()),
  listenNotificationNavigate: (handler: (click: HostNotificationClick) => void) =>
    listen<unknown>('host://notification-navigate', (event) => {
      const click = normalizeNotificationClick(event.payload)
      if (click) handler(click)
    }),
  listenKernelError: (handler: (error: KernelBootError) => void) =>
    listen<unknown>('host://kernel-error', (event) => handler(parseKernelBootError(event.payload))),
  listenKernelRestarted: (handler: () => void) =>
    listen<unknown>('host://kernel-restarted', () => handler()),
  listenVoiceState: listenVoiceState(listen),
})

export const createTauriHost = (invoke: TauriInvoke, listen: TauriEventListen) => ({
  getKernelInfo: () => invoke<KernelInfo>('host_get_kernel_info'),
  retryKernelBoot: () => invoke<KernelInfo>('host_retry_kernel_boot'),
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
  readClipboardText: async (): Promise<string> => {
    try {
      return (await invoke<string>('host_read_clipboard_text')) ?? ''
    } catch {
      return ''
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
  ...createVoiceCommands(invoke),
  getNotificationPermission: async (): Promise<NotificationPermissionState> => {
    try {
      return normalizePermission(await invoke<unknown>('host_get_notification_permission'))
    } catch {
      return webNotificationPermission()
    }
  },
  requestNotificationPermission: async (): Promise<NotificationPermissionState> => {
    try {
      return normalizePermission(await invoke<unknown>('host_request_notification_permission'))
    } catch {
      return webNotificationPermission()
    }
  },
  ...createHostEventListeners(listen),
})

export type TauriHost = ReturnType<typeof createTauriHost>

/** Lazy-loads `@tauri-apps/api` so this module stays the sole importer of Tauri JS APIs. */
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
