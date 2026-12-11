import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BaseWindow, Menu, WebContentsView } from 'electron'
import { classifyExternalUrl, IPC } from '../shared/ipc.ts'
import { openExternalUrl, registerIpcHandlers, WINDOWS_TITLE_BAR_OVERLAY } from './ipc.ts'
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

const resolveTitleBarStyle = (): 'hiddenInset' | 'hidden' | 'default' => {
  if (isMac) return 'hiddenInset'
  if (isWindows) return 'hidden'
  return 'default'
}

const installApplicationMenu = (getMainView: () => WebContentsView | null) => {
  if (!isMac) {
    Menu.setApplicationMenu(null)
    return
  }
  const isDev = Boolean(process.env.ELECTRON_RENDERER_URL) || !app.isPackaged
  const devItems: Electron.MenuItemConstructorOptions[] = isDev
    ? [{ role: 'toggleDevTools' }, { type: 'separator' }]
    : []
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            const view = getMainView()
            if (view && !view.webContents.isDestroyed()) {
              view.webContents.send(IPC.SETTINGS_OPEN)
            }
          },
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [...devItems, { role: 'togglefullscreen' }],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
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
      titleBarStyle: resolveTitleBarStyle(),
      ...(isMac ? { trafficLightPosition: { x: 16, y: 17 } } : {}),
      ...(isWindows ? { titleBarOverlay: WINDOWS_TITLE_BAR_OVERLAY.dark } : {}),
      backgroundColor: '#111215',
      show: false,
      autoHideMenuBar: !isMac,
    })
    mainWindow = win
    win.removeMenu?.()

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
      if (classifyExternalUrl(url)?.kind === 'external') {
        void openExternalUrl(url)
      }
      return { action: 'deny' }
    })
    const bundledRendererUrl = pathToFileURL(join(moduleDir, '../renderer/index.html')).href
    view.webContents.on('will-navigate', (event, url) => {
      const devUrl = process.env.ELECTRON_RENDERER_URL
      const targetPathUrl = url.split('#')[0]?.split('?')[0] ?? url
      const allowed = devUrl ? url.startsWith(devUrl) : targetPathUrl === bundledRendererUrl
      if (allowed) return
      event.preventDefault()
      if (classifyExternalUrl(url)?.kind === 'external') {
        void openExternalUrl(url)
      }
    })

    // Removing menu reload roles already stops browser reloads while letting Ctrl+R / F5 reach
    // xterm for shell history search and TUIs; only swallow explicit force-reload chords in prod.
    const isDev = Boolean(process.env.ELECTRON_RENDERER_URL) || !app.isPackaged
    if (!isDev) {
      view.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return
        const key = input.key.toLowerCase()
        if (input.meta && key === 'r') {
          event.preventDefault()
        } else if (input.control && input.shift && key === 'r') {
          event.preventDefault()
        }
      })
    }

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
    installApplicationMenu(() => mainView)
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
    const forceQuitTimer = setTimeout(() => app.exit(0), 11000)
    forceQuitTimer.unref()
    void kernel.stop().finally(() => {
      clearTimeout(forceQuitTimer)
      app.quit()
    })
  })
}
