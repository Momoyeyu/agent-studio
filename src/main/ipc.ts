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
import type {
  ClipboardImageResult,
  CommandPresetInput,
  RecoverySettings,
  StudioSnapshot,
} from '../shared/types.ts'
import { persistClipboardImage, scheduleUnusedClipboardImageCleanup } from './clipboard-image.ts'
import type { KernelClient } from './kernel-client.ts'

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

export const registerIpcHandlers = (
  kernel: KernelClient,
  getMainWindow: () => BaseWindow | null
) => {
  guarded(IPC.SNAPSHOT, () => kernel.call('snapshot'))

  guarded(
    IPC.PROJECT_CREATE,
    (_e, input: { name: string; root_dir: string; emoji?: string | null }) =>
      kernel.call('project.create', input)
  )
  guarded(IPC.PROJECT_RENAME, (_e, input: { id: string; name: string }) =>
    kernel.call('project.rename', input)
  )
  guarded(IPC.PROJECT_DELETE, (_e, input: { id: string }) => kernel.call('project.delete', input))

  guarded(IPC.TASK_CREATE, (_e, input: Record<string, unknown>) =>
    kernel.call('task.create', input)
  )
  guarded(IPC.TASK_RENAME, (_e, input: { id: string; name: string }) =>
    kernel.call('task.rename', input)
  )
  guarded(IPC.TASK_DELETE, (_e, input: { id: string }) => kernel.call('task.delete', input))

  guarded(IPC.NODE_RECRUIT, (_e, input: Record<string, unknown>) =>
    kernel.call('node.recruit', input)
  )
  guarded(IPC.NODE_RENAME, (_e, input: { task_id: string; target: string; name: string }) =>
    kernel.call('node.rename', input)
  )
  guarded(
    IPC.NODE_MOVE,
    (
      _e,
      input: {
        task_id: string
        target: string
        parent: string
        position?: 'inside' | 'before' | 'after'
      }
    ) => kernel.call('node.move', input)
  )
  guarded(IPC.NODE_START, (_e, input: { task_id: string; target: string }) =>
    kernel.call('node.start', input)
  )
  guarded(IPC.NODE_RESTART, (_e, input: { task_id: string; target: string }) =>
    kernel.call('node.restart', input)
  )
  guarded(IPC.NODE_STOP, (_e, input: { task_id: string; target: string }) =>
    kernel.call('node.stop', input)
  )
  guarded(IPC.NODE_DELETE, (_e, input: { task_id: string; target: string; recursive?: boolean }) =>
    kernel.call('node.delete', input)
  )
  guarded(
    IPC.NODE_SET_SESSION,
    (
      _e,
      input: { task_id: string; target: string; session_id: string | null; restart?: boolean }
    ) => kernel.call('node.setSession', input)
  )
  guarded(IPC.NODE_SWITCH, (_e, input: Record<string, unknown>) =>
    kernel.call('node.switch', input)
  )
  guarded(IPC.NODE_RETRY_HANDOFF, (_e, input: { task_id: string; target: string }) =>
    kernel.call('node.retryHandoff', input)
  )
  guarded(IPC.NODE_DISMISS_HANDOFF, (_e, input: { node_id: string }) =>
    kernel.call('node.dismissHandoff', input)
  )
  guarded(IPC.NODE_DISMISS_INTERACTION, (_e, input: { node_id: string }) =>
    kernel.call('node.dismissInteraction', input)
  )
  guarded(IPC.NODE_MARK_READ, (_e, input: { task_id: string; node_id: string }) =>
    kernel.call('node.markRead', input)
  )

  guarded(IPC.MESSAGE_SEND, (_e, input: Record<string, unknown>) =>
    kernel.call('message.send', input)
  )

  onGuarded(IPC.TERMINAL_INPUT, (_e, input: { node_id?: unknown; data?: unknown }) => {
    if (typeof input?.node_id !== 'string' || typeof input?.data !== 'string') return
    void kernel.terminalInput(input.node_id, input.data).catch(() => undefined)
  })
  onGuarded(IPC.TERMINAL_COMPOSING, (_e, input: { node_id?: unknown; composing?: unknown }) => {
    if (typeof input?.node_id !== 'string') return
    void kernel.setTerminalComposing(input.node_id, input.composing === true).catch(() => undefined)
  })
  guarded(IPC.TERMINAL_RESIZE, (_e, input: { node_id: string; cols: number; rows: number }) =>
    kernel.call('terminal.resize', input)
  )
  guarded(IPC.TERMINAL_HISTORY, (_e, input: { node_id: string }) =>
    kernel.call('terminal.history', input)
  )
  guarded(IPC.TERMINAL_SUBSCRIBE, async (_e, input: { node_id?: unknown }) => {
    kernel.setActiveTerminal(typeof input?.node_id === 'string' ? input.node_id : null)
  })

  guarded(IPC.PRESET_UPSERT, (_e, input: CommandPresetInput) =>
    kernel.call('preset.upsert', input as unknown as Record<string, unknown>)
  )
  guarded(IPC.PRESET_DELETE, (_e, input: { id: string }) => kernel.call('preset.delete', input))
  guarded(IPC.PRESET_MODELS, (_e, input: { id: string }) => kernel.call('preset.models', input))

  guarded(IPC.SKILL_STATUS, () => kernel.call('skill.status'))
  guarded(IPC.SKILL_INSTALL, () => kernel.call('skill.install'))

  guarded(IPC.SETTINGS_GET, () => kernel.getSettings())
  guarded(IPC.APP_INFO, async () => ({ version: app.getVersion(), platform: process.platform }))
  guarded(IPC.SETTINGS_UPDATE, (_e, input: Partial<RecoverySettings>) =>
    kernel.updateSettings({
      ...(typeof input?.auto_restore_on_startup === 'boolean'
        ? { auto_restore_on_startup: input.auto_restore_on_startup }
        : {}),
      ...(typeof input?.auto_continue_interrupted === 'boolean'
        ? { auto_continue_interrupted: input.auto_continue_interrupted }
        : {}),
    })
  )
  guarded(IPC.RECOVERY_GET_STATUS, () => kernel.getRecoveryStatus())
  guarded(IPC.RECOVERY_CANCEL, () => kernel.cancelRecovery())
  guarded(IPC.RECOVERY_RETRY_FAILED, () => kernel.retryFailedRecovery())
  guarded(IPC.RECOVERY_DISMISS, () => kernel.dismissRecovery())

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
    IPC.CLIPBOARD_RELEASE_IMAGE,
    (_e, input?: { filePath?: unknown }): Promise<boolean> =>
      Promise.resolve(
        scheduleUnusedClipboardImageCleanup({
          filePath: input?.filePath,
          tempDir: app.getPath('temp'),
        })
      )
  )

  guarded(IPC.REPORT_LIST, (_e, input: { taskId: string }) => kernel.call('report.list', input))
  guarded(IPC.REPORT_DELETE, (_e, input: { reportId: string }) =>
    kernel.call('report.delete', input)
  )
  guarded(IPC.REPORT_MARK_READ, (_e, input: { taskId: string }) =>
    kernel.call('report.markRead', input)
  )
}
