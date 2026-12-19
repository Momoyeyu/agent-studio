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
import { loadDefaultTauriHost, type TauriHost } from './tauri-host.ts'

export interface FocusAggregator {
  readonly isUnfocused: () => boolean
  readonly report: (focused: boolean, visible: boolean) => void
  readonly subscribe: (callback: (focusedAndVisible: boolean) => void) => Unsubscribe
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
  }
}

const MAX_PENDING_NAVIGATES = 16

const createNavigateDispatcher = () => {
  const listeners = new Set<(payload: NotificationNavigatePayload) => void>()
  const pending: NotificationNavigatePayload[] = []
  return {
    dispatch: (payload: NotificationNavigatePayload) => {
      if (listeners.size === 0) {
        pending.push(payload)
        while (pending.length > MAX_PENDING_NAVIGATES) pending.shift()
        return
      }
      for (const listener of [...listeners]) listener(payload)
    },
    subscribe: (callback: (payload: NotificationNavigatePayload) => void): Unsubscribe => {
      listeners.add(callback)
      if (pending.length > 0) {
        for (const payload of pending.splice(0)) callback(payload)
      }
      return () => {
        listeners.delete(callback)
      }
    },
  }
}

export interface TauriRuntimeBridge {
  readonly bridge: StudioHostBridge
  readonly host: TauriHost
  readonly kernel: KernelTransport
  readonly focus: FocusAggregator
  readonly transport: TauriBridgeTransport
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

/**
 * Boots the Tauri host bridge: reads `{ url, token }` from `host_get_kernel_info`, connects the
 * renderer directly to Kernel HTTP/WS, and wires the 16 host commands + 2 host events.
 * Notification clicks: payload clicks dispatch once via `api.onNotificationNavigate`; batchId-only
 * clicks are left to `RendererDecisionNotificationsController` (single navigation channel).
 */
export const bootstrapTauriBridge = async (
  options: BootstrapTauriBridgeOptions = {}
): Promise<TauriRuntimeBridge> => {
  const host = await (options.loadHost ?? loadDefaultTauriHost)()
  const kernelInfo = await host.getKernelInfo()
  const userAgent =
    options.userAgent ?? (typeof navigator === 'undefined' ? '' : navigator.userAgent)
  const appInfo = await host.getAppInfo().catch(() => null)
  const platform = resolvePlatform(appInfo?.platform, userAgent)

  const focus = createFocusAggregator(
    options.initialFocus?.focused ?? (typeof document === 'undefined' ? true : document.hasFocus()),
    options.initialFocus?.visible ??
      (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden')
  )
  const uiSettingsListeners = new Set<(settings: UiSettings) => void>()
  const clickListeners = new Set<(click: HostNotificationClick) => void>()
  const openSettingsListeners = new Set<() => void>()
  const navigate = createNavigateDispatcher()

  const createKernel = options.createKernel ?? createKernelTransport
  const kernel = createKernel({
    url: kernelInfo.url,
    token: kernelInfo.token,
    onUiSettingsChanged: (settings) => {
      for (const listener of [...uiSettingsListeners]) listener(settings)
    },
  })

  const unlistenNavigate = await host
    .listenNotificationNavigate((click) => {
      for (const listener of [...clickListeners]) listener(click)
      if (click.payload) navigate.dispatch(click.payload)
    })
    .catch(() => () => undefined)
  const unlistenOpenSettings = await host
    .listenOpenSettings(() => {
      for (const listener of [...openSettingsListeners]) listener()
    })
    .catch(() => () => undefined)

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
    onOpenSettings: (callback) => {
      openSettingsListeners.add(callback)
      return () => {
        openSettingsListeners.delete(callback)
      }
    },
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
    listenNotificationClick: async (handler) => {
      clickListeners.add(handler)
      return () => {
        clickListeners.delete(handler)
      }
    },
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
    dispose: () => {
      unlistenNavigate()
      unlistenOpenSettings()
      clickListeners.clear()
      openSettingsListeners.clear()
      uiSettingsListeners.clear()
      kernel.dispose()
    },
  }
}
