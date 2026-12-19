import { join } from 'node:path'
import { app, type BaseWindow, type WebContentsView } from 'electron'
import { IPC } from '../shared/ipc.ts'
import { BUILD_IDENTITY } from '../shared/release-channel.ts'
import type { UiSettings, UserReport } from '../shared/types.ts'
import { createDecisionNotifications } from './decision-notifications.ts'
import { registerIpcHandlers } from './ipc.ts'
import { KernelClient } from './kernel-client.ts'
import { createMainSurface, installApplicationMenu, resolveAppIcon } from './main-window.ts'
import { installQuitFlow } from './quit-flow.ts'
import { isMainWindowUnfocused, mainWindowFocusState } from './window-state.ts'

const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'

app.setName(BUILD_IDENTITY.appName)
if (isWindows) {
  app.setAppUserModelId(BUILD_IDENTITY.appId)
}
app.setPath('userData', join(app.getPath('appData'), BUILD_IDENTITY.userDataDirName))

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
} else {
  let mainWindow: BaseWindow | null = null
  let mainView: WebContentsView | null = null
  let kernel: KernelClient | null = null
  let rendererFocused = true
  let rendererVisible = true
  const iconPath = resolveAppIcon()

  const syncWindowFocusState = () => {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
    const focused = Boolean(win?.isFocused() && !win.isMinimized() && rendererFocused)
    const visible = Boolean(win?.isVisible() && !win.isMinimized() && rendererVisible)
    mainWindowFocusState.focused = focused
    mainWindowFocusState.visible = visible
    notifications.handleWindowFocus(focused && visible)
  }

  const openMainSurface = () => {
    const { window, view } = createMainSurface(iconPath)
    mainWindow = window
    mainView = view
    window.on('focus', syncWindowFocusState)
    window.on('blur', syncWindowFocusState)
    window.on('hide', syncWindowFocusState)
    window.on('show', syncWindowFocusState)
    window.on('minimize', syncWindowFocusState)
    window.on('restore', syncWindowFocusState)
    window.on('closed', () => {
      mainView = null
      if (mainWindow === window) mainWindow = null
      syncWindowFocusState()
    })
    syncWindowFocusState()
    notifications.refreshWindowChrome()
  }

  const focusMainSurface = (): WebContentsView | null => {
    if (!mainView || mainView.webContents.isDestroyed()) openMainSurface()
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      if (!mainWindow.isVisible()) mainWindow.show()
      mainWindow.focus()
    }
    mainView?.webContents.focus()
    syncWindowFocusState()
    return mainView
  }

  const notifications = createDecisionNotifications({
    platform: process.platform,
    getSnapshot: () => {
      if (!kernel) throw new Error('Kernel not started')
      return kernel.call('snapshot')
    },
    getUiSettings: () => {
      if (!kernel) throw new Error('Kernel not started')
      return kernel.call<UiSettings>('uiSettings.get')
    },
    listReports: (taskId) => {
      if (!kernel) throw new Error('Kernel not started')
      return kernel.call<{ items?: UserReport[] }>('report.list', { task_id: taskId })
    },
    getMainWindow: () => mainWindow,
    focusMainWindow: focusMainSurface,
    isUnfocused: isMainWindowUnfocused,
  })

  app.on('second-instance', () => {
    focusMainSurface()
  })

  app.whenReady().then(async () => {
    installApplicationMenu(() => mainView)
    if (isMac && iconPath) {
      app.dock?.setIcon(iconPath)
    }
    const studioHome =
      process.env.AGENT_STUDIO_HOME?.trim() || join(app.getPath('home'), BUILD_IDENTITY.homeDirName)
    const dbPath = process.env.AGENT_STUDIO_DB ?? join(studioHome, 'studio.db')
    kernel = new KernelClient(
      dbPath,
      (event) => {
        notifications.handleEvent(event)
        if (mainView && !mainView.webContents.isDestroyed()) {
          mainView.webContents.send(IPC.EVENT, event)
        }
      },
      () => void notifications.rehydrate(),
      studioHome
    )
    installQuitFlow({ getKernel: () => kernel })
    registerIpcHandlers(kernel, () => mainWindow, {
      onUiSettingsChanged: (settings) => notifications.updateUiSettings(settings),
      onWindowFocusReported: (focused, visible) => {
        if (focused !== undefined) rendererFocused = focused
        if (visible !== undefined) rendererVisible = visible
        syncWindowFocusState()
      },
    })
    try {
      await kernel.start()
      void notifications.start()
    } catch (error) {
      console.error('Failed to start Agent Studio kernel:', error)
    }
    openMainSurface()

    app.on('activate', () => {
      if (!mainView) openMainSurface()
    })
  })

  app.on('window-all-closed', () => {
    if (!isMac) app.quit()
  })
}
