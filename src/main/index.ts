import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BaseWindow, shell, WebContentsView } from 'electron'
import { IPC } from '../shared/ipc.ts'
import { registerIpcHandlers, WINDOWS_TITLE_BAR_OVERLAY } from './ipc.ts'
import { KernelClient } from './kernel-client.ts'

const moduleDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'

const resolveAppIcon = (): string | undefined => {
  const names = isWindows ? ['icon.ico', 'icon.png'] : ['icon.png']
  for (const name of names) {
    const candidates = [
      resolve(moduleDir, '../../resources', name),
      join(app.getAppPath(), 'resources', name),
    ]
    const found = candidates.find((candidate) => existsSync(candidate))
    if (found) return found
  }
  return undefined
}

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

  const createMainSurface = () => {
    const win = new BaseWindow({
      width: 1440,
      height: 920,
      minWidth: 960,
      minHeight: 600,
      title: 'Agent Studio',
      ...(iconPath ? { icon: iconPath } : {}),
      titleBarStyle: isMac ? 'hiddenInset' : isWindows ? 'hidden' : 'default',
      ...(isMac ? { trafficLightPosition: { x: 16, y: 17 } } : {}),
      ...(isWindows ? { titleBarOverlay: WINDOWS_TITLE_BAR_OVERLAY.dark } : {}),
      backgroundColor: '#111215',
      show: false,
    })
    mainWindow = win

    const view = new WebContentsView({
      webPreferences: {
        preload: join(moduleDir, '../preload/index.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    })
    mainView = view
    win.contentView.addChildView(view)

    const fitView = () => {
      const { width, height } = win.getContentBounds()
      view.setBounds({ x: 0, y: 0, width, height })
    }
    fitView()
    win.on('resize', fitView)

    view.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('https://') || url.startsWith('http://')) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })
    view.webContents.on('will-navigate', (event, url) => {
      const devUrl = process.env.ELECTRON_RENDERER_URL
      const allowed = devUrl ? url.startsWith(devUrl) : url.startsWith('file://')
      if (!allowed) event.preventDefault()
    })

    view.webContents.once('did-finish-load', () => win.show())

    if (process.env.ELECTRON_RENDERER_URL) {
      void view.webContents.loadURL(process.env.ELECTRON_RENDERER_URL)
    } else {
      void view.webContents.loadFile(join(moduleDir, '../renderer/index.html'))
    }

    win.on('closed', () => {
      mainView = null
      if (mainWindow === win) mainWindow = null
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
    if (process.platform === 'darwin' && iconPath) {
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
    createMainSurface()

    app.on('activate', () => {
      if (!mainView) createMainSurface()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', (event) => {
    if (quitting || !kernel) return
    event.preventDefault()
    quitting = true
    const forceQuitTimer = setTimeout(() => app.exit(0), 8000)
    forceQuitTimer.unref()
    void kernel.stop().finally(() => {
      clearTimeout(forceQuitTimer)
      app.quit()
    })
  })
}
