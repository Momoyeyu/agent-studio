import { fileURLToPath } from 'node:url'
import {
  app,
  type BaseWindow,
  clipboard,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  shell,
} from 'electron'
import { classifyExternalUrl, IPC, isExecutableFilePath } from '../shared/ipc.ts'
import { BUILD_CHANNEL, BUILD_IDENTITY, formatChannelVersion } from '../shared/release-channel.ts'
import type {
  ClipboardImageResult,
  RecoverySettings,
  StudioSnapshot,
  UiSettings,
} from '../shared/types.ts'
import {
  persistClipboardImage,
  readManagedClipboardImagePreview,
  scheduleUnusedClipboardImageCleanup,
} from './clipboard-image.ts'
import type { KernelClient } from './kernel-client.ts'
import { mainWindowFocusState } from './window-state.ts'

export const WINDOWS_TITLE_BAR_OVERLAY: Record<'dark' | 'light', Electron.TitleBarOverlayOptions> =
  {
    dark: { color: '#111215', symbolColor: '#eceef2', height: 48 },
    light: { color: '#ffffff', symbolColor: '#1e293b', height: 48 },
  }

const isTrustedSender = (event: Pick<IpcMainInvokeEvent, 'senderFrame'>): boolean => {
  const url = event.senderFrame?.url ?? ''
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl && url.startsWith(devUrl)) return true
  return url.startsWith('file://')
}

const guarded = <T extends unknown[], R>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: T) => Promise<R>
) => {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted IPC sender')
    return handler(event, ...(args as T))
  })
}

const onGuarded = <T extends unknown[]>(
  channel: string,
  handler: (event: IpcMainEvent, ...args: T) => void
) => {
  ipcMain.on(channel, (event, ...args) => {
    if (!isTrustedSender(event)) return
    handler(event, ...(args as T))
  })
}

export const openExternalUrl = async (rawUrl: unknown): Promise<boolean> => {
  const target = classifyExternalUrl(rawUrl)
  if (!target) return false
  try {
    if (target.kind === 'file') {
      const localPath = fileURLToPath(target.url)
      // Never shell-execute scripts/bundles/installers from terminal links; reveal them instead.
      if (isExecutableFilePath(localPath)) {
        shell.showItemInFolder(localPath)
        return true
      }
      const error = await shell.openPath(localPath)
      return !error
    }
    await shell.openExternal(target.url)
    return true
  } catch {
    return false
  }
}

const RPC_FORWARD_CHANNELS = [
  [IPC.SNAPSHOT, 'snapshot'],
  [IPC.PROJECT_CREATE, 'project.create'],
  [IPC.PROJECT_RENAME, 'project.rename'],
  [IPC.PROJECT_DELETE, 'project.delete'],
  [IPC.PROJECT_GIT_INFO, 'project.gitInfo'],
  [IPC.WORKTREE_INSPECT, 'worktree.inspect'],
  [IPC.TASK_CREATE, 'task.create'],
  [IPC.TASK_RENAME, 'task.rename'],
  [IPC.TASK_DELETE, 'task.delete'],
  [IPC.NODE_RECRUIT, 'node.recruit'],
  [IPC.NODE_RENAME, 'node.rename'],
  [IPC.NODE_UPDATE_SETTINGS, 'node.updateSettings'],
  [IPC.NODE_MOVE, 'node.move'],
  [IPC.NODE_START, 'node.start'],
  [IPC.NODE_RESTART, 'node.restart'],
  [IPC.NODE_DELETE, 'node.delete'],
  [IPC.NODE_SET_SESSION, 'node.setSession'],
  [IPC.NODE_RELEASE_SESSION_CONFLICT, 'node.releaseSessionConflict'],
  [IPC.NODE_SWITCH, 'node.switch'],
  [IPC.NODE_RETRY_HANDOFF, 'node.retryHandoff'],
  [IPC.NODE_DISMISS_HANDOFF, 'node.dismissHandoff'],
  [IPC.NODE_DISMISS_INTERACTION, 'node.dismissInteraction'],
  [IPC.NODE_MARK_READ, 'node.markRead'],
  [IPC.MESSAGE_SEND, 'message.send'],
  [IPC.TERMINAL_RESIZE, 'terminal.resize'],
  [IPC.TERMINAL_HISTORY, 'terminal.history'],
  [IPC.PRESET_UPSERT, 'preset.upsert'],
  [IPC.PRESET_DELETE, 'preset.delete'],
  [IPC.PRESET_MODELS, 'preset.models'],
  [IPC.SKILL_STATUS, 'skill.status'],
  [IPC.SKILL_INSTALL, 'skill.install'],
  [IPC.REPORT_LIST, 'report.list'],
  [IPC.REPORT_DELETE, 'report.delete'],
  [IPC.REPORT_MARK_READ, 'report.markRead'],
  [IPC.SETTINGS_GET, 'settings.get'],
  [IPC.UI_SETTINGS_GET, 'uiSettings.get'],
  [IPC.UI_SETTINGS_UPDATE, 'uiSettings.update'],
  [IPC.NODE_VIEWS_GET, 'nodeViews.get'],
  [IPC.NODE_VIEWS_UPDATE, 'nodeViews.update'],
  [IPC.CHAT_SUBSCRIBE, 'chat.subscribe'],
  [IPC.CHAT_UNSUBSCRIBE, 'chat.unsubscribe'],
  [IPC.CHAT_HISTORY, 'chat.history'],
  [IPC.CHAT_DRAFT_SYNC, 'chat.draftSync'],
  [IPC.CHAT_DRAFT_RECONCILE, 'chat.draftReconcile'],
  [IPC.NODE_DIFF_SUMMARY, 'node.diffSummary'],
  [IPC.NODE_DIFF_FILE, 'node.diffFile'],
  [IPC.RECOVERY_GET_STATUS, 'recovery.status'],
  [IPC.RECOVERY_CANCEL, 'recovery.cancel'],
  [IPC.RECOVERY_RETRY_FAILED, 'recovery.retryFailed'],
  [IPC.RECOVERY_DISMISS, 'recovery.dismiss'],
] as const

const pickRecoverySettings = (input: Partial<RecoverySettings>): Partial<RecoverySettings> => ({
  ...(typeof input?.auto_restore_on_startup === 'boolean'
    ? { auto_restore_on_startup: input.auto_restore_on_startup }
    : {}),
  ...(typeof input?.auto_continue_interrupted === 'boolean'
    ? { auto_continue_interrupted: input.auto_continue_interrupted }
    : {}),
  ...(typeof input?.auto_sleep_idle_minutes === 'number' &&
  Number.isFinite(input.auto_sleep_idle_minutes) &&
  input.auto_sleep_idle_minutes >= 0
    ? { auto_sleep_idle_minutes: input.auto_sleep_idle_minutes }
    : {}),
})

export interface MainIpcHooks {
  onUiSettingsChanged?: (settings: UiSettings) => void
  onWindowFocusReported?: (focused: boolean | undefined, visible: boolean | undefined) => void
}

const buildAppInfo = () => ({
  version: app.getVersion(),
  display_version: formatChannelVersion(BUILD_CHANNEL, app.getVersion()),
  channel: BUILD_CHANNEL,
  app_name: BUILD_IDENTITY.appName,
  platform: process.platform,
})

export const registerIpcHandlers = (
  kernel: KernelClient,
  getMainWindow: () => BaseWindow | null,
  hooks?: MainIpcHooks
) => {
  for (const [channel, method] of RPC_FORWARD_CHANNELS) {
    guarded(channel, async (_e, input?: Record<string, unknown>) => {
      const result = await kernel.call(method, input)
      if (method === 'uiSettings.update' && result && typeof result === 'object') {
        hooks?.onUiSettingsChanged?.(result as UiSettings)
      }
      return result
    })
  }

  onGuarded(IPC.TERMINAL_INPUT, (_e, input: { node_id?: unknown; data?: unknown }) => {
    if (typeof input?.node_id !== 'string' || typeof input?.data !== 'string') return
    void kernel.terminalInput(input.node_id, input.data).catch(() => undefined)
  })
  onGuarded(IPC.TERMINAL_COMPOSING, (_e, input: { node_id?: unknown; composing?: unknown }) => {
    if (typeof input?.node_id !== 'string') return
    void kernel.setTerminalComposing(input.node_id, input.composing === true).catch(() => undefined)
  })
  onGuarded(IPC.WINDOW_FOCUS_STATE, (_e, input: { focused?: unknown; visible?: unknown }) => {
    const focused = typeof input?.focused === 'boolean' ? input.focused : undefined
    const visible = typeof input?.visible === 'boolean' ? input.visible : undefined
    if (focused !== undefined) mainWindowFocusState.focused = focused
    if (visible !== undefined) mainWindowFocusState.visible = visible
    hooks?.onWindowFocusReported?.(focused, visible)
  })

  guarded(IPC.TERMINAL_SUBSCRIBE, async (_e, input: { node_id?: unknown }) => {
    kernel.setActiveTerminal(typeof input?.node_id === 'string' ? input.node_id : null)
  })

  guarded(IPC.APP_INFO, async () => buildAppInfo())
  guarded(IPC.SETTINGS_UPDATE, (_e, input: Partial<RecoverySettings>) =>
    kernel.call('settings.update', pickRecoverySettings(input))
  )

  guarded(IPC.THEME_CHANGE, async (_e, input: { theme?: string }) => {
    if (process.platform !== 'win32') return
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    const theme = input?.theme === 'light' ? 'light' : 'dark'
    win.setTitleBarOverlay(WINDOWS_TITLE_BAR_OVERLAY[theme])
  })

  guarded(IPC.DIALOG_PICK_DIR, async (_event, input?: { title?: string; defaultPath?: string }) => {
    const win = getMainWindow()
    const options = {
      title: input?.title ?? 'Choose project directory',
      defaultPath: input?.defaultPath,
      properties: ['openDirectory', 'createDirectory'] as Array<
        'openDirectory' | 'createDirectory'
      >,
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    return { canceled: result.canceled, path: result.filePaths[0] }
  })

  guarded(IPC.SHELL_OPEN_PATH, async (_e, input: { path: string }) => {
    return shell.openPath(input.path)
  })

  guarded(IPC.SHELL_OPEN_EXTERNAL, (_e, input: { url: string }) => openExternalUrl(input?.url))

  guarded(
    IPC.CLIPBOARD_READ_IMAGE,
    async (_e, input?: { taskId?: unknown }): Promise<ClipboardImageResult> => {
      const image = clipboard.readImage()
      if (image.isEmpty()) return { hasImage: false }
      return persistClipboardImage({
        png: image.toPNG(),
        taskId: input?.taskId,
        tempDir: app.getPath('temp'),
        resolveProjectRoot: async (taskId) => {
          const snapshot = await kernel.call<StudioSnapshot>('snapshot')
          const task = snapshot.tasks.find((item) => item.id === taskId)
          const project = task
            ? snapshot.projects.find((item) => item.id === task.project_id)
            : undefined
          return project?.root_dir ?? null
        },
      })
    }
  )

  guarded(
    IPC.CLIPBOARD_PREVIEW_IMAGE,
    (_e, input?: { filePath?: unknown }): Promise<{ dataUrl: string | null }> =>
      Promise.resolve(readManagedClipboardImagePreview(input?.filePath, app.getPath('temp')))
  )

  guarded(
    IPC.CLIPBOARD_RELEASE_IMAGE,
    (_e, input?: { filePath?: unknown }): Promise<boolean> =>
      Promise.resolve(
        scheduleUnusedClipboardImageCleanup({
          filePath: input?.filePath,
          tempDir: app.getPath('temp'),
        })
      )
  )
}
