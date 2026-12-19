import type { NotificationNavigatePayload, UiSettings } from '../../../shared/types.ts'
import type {
  AgentStudioBridge,
  HostNotificationClick,
  HostPlatform,
  StudioHostBridge,
  Unsubscribe,
} from './host-bridge.ts'
import { createKernelTransport, type KernelTransport } from './kernel-transport.ts'
import {
  createTauriBridge,
  detectHostPlatformFromUserAgent,
  type TauriBridgeTransport,
} from './tauri-bridge.ts'
import { type KernelInfo, loadDefaultTauriHost, type TauriHost } from './tauri-host.ts'

export interface FocusAggregator {
  readonly isUnfocused: () => boolean
  readonly report: (focused: boolean, visible: boolean) => void
  readonly subscribe: (callback: (focusedAndVisible: boolean) => void) => Unsubscribe
  readonly dispose: () => void
}

/** Aggregates renderer focus + visibility into `focusedAndVisible` (mirrors `src/main/index.ts:34-41`). */
export const createFocusAggregator = (initialFocused: boolean, initialVisible: boolean) => {
  let focused = initialFocused
  let visible = initialVisible
  let lastEmitted = focused && visible
  const listeners = new Set<(focusedAndVisible: boolean) => void>()
  return {
    isUnfocused: () => !(focused && visible),
    report: (nextFocused: boolean, nextVisible: boolean) => {
      if (typeof nextFocused === 'boolean') focused = nextFocused
      if (typeof nextVisible === 'boolean') visible = nextVisible
      const next = focused && visible
      if (next === lastEmitted) return
      lastEmitted = next
      for (const listener of [...listeners]) listener(next)
    },
    subscribe: (callback: (focusedAndVisible: boolean) => void): Unsubscribe => {
      listeners.add(callback)
      return () => {
        listeners.delete(callback)
      }
    },
    dispose: () => listeners.clear(),
  }
}

const MAX_PENDING_NAVIGATES = 16
const MAX_PENDING_CLICKS = 16
const MAX_PENDING_OPEN_SETTINGS = 4

// Buffers items that arrive before the first subscriber attaches (e.g. right after window recreation),
// then replays them in order to that first subscriber.
const createBufferedChannel = <T>(maxPending: number) => {
  const listeners = new Set<(item: T) => void>()
  const pending: T[] = []
  return {
    dispatch: (item: T) => {
      if (listeners.size === 0) {
        pending.push(item)
        while (pending.length > maxPending) pending.shift()
        return
      }
      for (const listener of [...listeners]) listener(item)
    },
    subscribe: (callback: (item: T) => void): Unsubscribe => {
      listeners.add(callback)
      if (pending.length > 0) {
        for (const item of pending.splice(0)) callback(item)
      }
      return () => {
        listeners.delete(callback)
      }
    },
    dispose: () => {
      listeners.clear()
      pending.length = 0
    },
  }
}

export interface TauriRuntimeBridge {
  readonly bridge: StudioHostBridge
  readonly host: TauriHost
  readonly kernel: KernelTransport
  readonly focus: FocusAggregator
  readonly transport: TauriBridgeTransport
  readonly dispatchNavigate: (payload: NotificationNavigatePayload) => void
  readonly dispose: () => void
}

export interface BootstrapTauriBridgeOptions {
  loadHost?: () => Promise<TauriHost>
  createKernel?: typeof createKernelTransport
  userAgent?: string
  initialFocus?: { focused: boolean; visible: boolean }
}

const resolvePlatform = (appPlatform: string | undefined, userAgent: string): HostPlatform => {
  if (appPlatform === 'darwin' || appPlatform === 'win32' || appPlatform === 'linux') {
    return appPlatform
  }
  return detectHostPlatformFromUserAgent(userAgent)
}

interface HostEventChannels {
  clicks: ReturnType<typeof createBufferedChannel<HostNotificationClick>>
  navigate: ReturnType<typeof createBufferedChannel<NotificationNavigatePayload>>
  openSettings: ReturnType<typeof createBufferedChannel<null>>
}

// Subscribed before `getKernelInfo()` so `Cmd+,` or a notification click during kernel startup lands
// in the bounded buffers instead of being dropped before the App mounts.
const subscribeHostEvents = (host: TauriHost, channels: HostEventChannels) => {
  const unlistenNavigate = host
    .listenNotificationNavigate((click) => {
      // Single navigation channel: payload clicks dispatch here (after the controller focuses the window);
      // `{ batchId }`-only clicks are resolved by the controller and fed back through `dispatchNavigate`.
      channels.clicks.dispatch(click)
      if (click.payload) channels.navigate.dispatch(click.payload)
    })
    .catch(() => () => undefined)
  const unlistenOpenSettings = host
    .listenOpenSettings(() => channels.openSettings.dispatch(null))
    .catch(() => () => undefined)
  const pending = [unlistenNavigate, unlistenOpenSettings] as const
  return {
    settle: () => Promise.all(pending),
    abort: () => {
      for (const item of pending) void item.then((unlisten) => unlisten()).catch(() => undefined)
    },
  }
}

/**
 * Boots the Tauri host bridge: subscribes host events, reads `{ url, token }` from
 * `host_get_kernel_info`, connects the renderer directly to Kernel HTTP/WS, and wires the 16 host
 * commands + 2 host events.
 */
export const bootstrapTauriBridge = async (
  options: BootstrapTauriBridgeOptions = {}
): Promise<TauriRuntimeBridge> => {
  const host = await (options.loadHost ?? loadDefaultTauriHost)()
  const uiSettingsListeners = new Set<(settings: UiSettings) => void>()
  const clicks = createBufferedChannel<HostNotificationClick>(MAX_PENDING_CLICKS)
  const navigate = createBufferedChannel<NotificationNavigatePayload>(MAX_PENDING_NAVIGATES)
  const openSettings = createBufferedChannel<null>(MAX_PENDING_OPEN_SETTINGS)
  const hostEvents = subscribeHostEvents(host, { clicks, navigate, openSettings })

  let kernelInfo: KernelInfo
  try {
    kernelInfo = await host.getKernelInfo()
  } catch (err) {
    hostEvents.abort()
    throw err
  }
  const [unlistenNavigate, unlistenOpenSettings] = await hostEvents.settle()
  const userAgent =
    options.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent)
  const appInfo = await host.getAppInfo().catch(() => null)
  const platform = resolvePlatform(appInfo?.platform, userAgent)

  const focus = createFocusAggregator(
    options.initialFocus?.focused ?? (typeof document === 'undefined' ? true : document.hasFocus()),
    options.initialFocus?.visible ??
      (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden')
  )

  const createKernel = options.createKernel ?? createKernelTransport
  const kernel = createKernel({
    url: kernelInfo.url,
    token: kernelInfo.token,
    onUiSettingsChanged: (settings) => {
      for (const listener of [...uiSettingsListeners]) listener(settings)
    },
  })

  const api: AgentStudioBridge = {
    ...kernel.api,
    platform,
    getAppInfo: () => host.getAppInfo(),
    pickDirectory: (input) => host.pickDirectory(input),
    openPath: (path) => host.openPath(path),
    openExternal: (url) => host.openExternal(url),
    readClipboardImage: (input) => host.readClipboardImage(input),
    previewClipboardImage: (input) => host.previewClipboardImage(input),
    releaseClipboardImage: (input) => host.releaseClipboardImage(input),
    syncTheme: (theme) => host.syncTheme(theme),
    reportWindowFocus: (focused, visible) => {
      focus.report(focused, visible)
      host.reportWindowFocus(focused, visible)
    },
    onOpenSettings: (callback) => openSettings.subscribe(() => callback()),
    onNotificationNavigate: (callback) => navigate.subscribe(callback),
  }

  const transport: TauriBridgeTransport = {
    platform,
    api,
    showNotification: (request) => host.showNotification(request),
    presentBadge: (presentation) => host.presentBadge(presentation),
    // Rust focuses/restores the main window before emitting `host://notification-navigate`.
    focusMainWindow: () => {
      if (typeof window !== 'undefined') window.focus()
    },
    listenNotificationClick: async (handler) => clicks.subscribe(handler),
    listenWindowFocus: async (handler) => focus.subscribe(handler),
    isUnfocused: () => focus.isUnfocused(),
    onUiSettingsChanged: (callback) => {
      uiSettingsListeners.add(callback)
      return () => {
        uiSettingsListeners.delete(callback)
      }
    },
  }

  return {
    bridge: createTauriBridge(transport),
    host,
    kernel,
    focus,
    transport,
    dispatchNavigate: navigate.dispatch,
    dispose: () => {
      unlistenNavigate()
      unlistenOpenSettings()
      clicks.dispose()
      navigate.dispose()
      openSettings.dispose()
      focus.dispose()
      uiSettingsListeners.clear()
      kernel.dispose()
    },
  }
}
