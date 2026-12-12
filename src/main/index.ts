import { join } from 'node:path'
import { app, type BaseWindow, type WebContentsView } from 'electron'
import { IPC } from '../shared/ipc.ts'
import { registerIpcHandlers } from './ipc.ts'
import { KernelClient } from './kernel-client.ts'
import { createMainSurface, installApplicationMenu, resolveAppIcon } from './main-window.ts'

const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'

app.setName('Agent Studio')
if (isWindows) {
  app.setAppUserModelId('dev.agentstudio.app')
}
app.setPath('userData', join(app.getPath('appData'), 'agent-studio'))

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
} else {
  let mainWindow: BaseWindow | null = null
  let mainView: WebContentsView | null = null
  let kernel: KernelClient | null = null
  let quitting = false
  const iconPath = resolveAppIcon()

  const openMainSurface = () => {
    const { window, view } = createMainSurface(iconPath)
    mainWindow = window
    mainView = view
    window.on('closed', () => {
      mainView = null
      if (mainWindow === window) mainWindow = null
    })
  }

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
    mainView?.webContents.focus()
  })

  app.whenReady().then(async () => {
    installApplicationMenu(() => mainView)
    if (isMac && iconPath) {
      app.dock?.setIcon(iconPath)
    }
    const dbPath =
      process.env.AGENT_STUDIO_DB ?? join(app.getPath('home'), '.agent-studio', 'studio.db')
    kernel = new KernelClient(dbPath, (event) => {
      if (mainView && !mainView.webContents.isDestroyed()) {
        mainView.webContents.send(IPC.EVENT, event)
      }
    })
    registerIpcHandlers(kernel, () => mainWindow)
    try {
      await kernel.start()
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

  app.on('before-quit', (event) => {
    if (quitting || !kernel) return
    event.preventDefault()
    quitting = true
    const forceQuitTimer = setTimeout(() => app.exit(0), 11000)
    forceQuitTimer.unref()
    void kernel.stop().finally(() => {
      clearTimeout(forceQuitTimer)
      app.quit()
    })
  })
}
