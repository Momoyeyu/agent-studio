import type { NotificationNavigatePayload, UiSettings } from '../../../shared/types.ts'
import {
  detectHostPlatformFromUserAgent,
  type HostNotificationClick,
  type HostPlatform,
  type StudioHostBridge,
  type Unsubscribe,
} from './host-bridge.ts'
import { createKernelTransport, type KernelTransport } from './kernel-transport.ts'
import {
  type KernelBootError,
  type KernelInfo,
  loadDefaultTauriHost,
  normalizeRestoredFromBackup,
  parseKernelBootError,
  type RestoredFromBackup,
  type TauriHost,
} from './tauri-host.ts'

export interface FocusAggregator {
  readonly isUnfocused: () => boolean
  readonly report: (focused: boolean, visible: boolean) => void
  readonly subscribe: (callback: (focusedAndVisible: boolean) => void) => Unsubscribe
  readonly dispose: () => void
}

/** Aggregates renderer focus + visibility into `focusedAndVisible` (true only when both hold). */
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
const MAX_PENDING_KERNEL_EVENTS = 4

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
  readonly dispatchNavigate: (payload: NotificationNavigatePayload) => void
  /** Fires after WS (re)connect, including the reconnect triggered by a guardian endpoint refresh. */
  readonly onReconnect: (callback: () => void) => Unsubscribe
  /** Emits ready-line `restored_from_backup` once at boot (buffered) and after a restart-time restore. */
  readonly subscribeRestoredFromBackup: (
    callback: (info: RestoredFromBackup) => void
  ) => Unsubscribe
  readonly subscribeKernelError: (callback: (error: KernelBootError) => void) => Unsubscribe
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
  onKernelError: (error: KernelBootError) => void
  onKernelRestarted: () => void
}

// Subscribed before `getKernelInfo()` so `Cmd+,`, notification clicks, or guardian events during kernel
// startup land in the bounded buffers instead of being dropped before the App mounts.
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
  const unlistenKernelError = host
    .listenKernelError(channels.onKernelError)
    .catch(() => () => undefined)
  const unlistenKernelRestarted = host
    .listenKernelRestarted(channels.onKernelRestarted)
    .catch(() => () => undefined)
  const pending = [
    unlistenNavigate,
    unlistenOpenSettings,
    unlistenKernelError,
    unlistenKernelRestarted,
  ] as const
  return {
    settle: () => Promise.all(pending),
    abort: () => {
      for (const item of pending) void item.then((unlisten) => unlisten()).catch(() => undefined)
    },
  }
}

// Shell guardian events (G3): on restart re-read `host_get_kernel_info` (new port + token per boot),
// repoint the transport (its WS open then drives rehydration once), and surface any restart-time DB
// restore. On crash loop (event or failed refresh) stop the WS reconnect loop and show the error.
const createKernelGuardian = () => {
  const kernelError = createBufferedChannel<KernelBootError>(MAX_PENDING_KERNEL_EVENTS)
  const restoredBackup = createBufferedChannel<RestoredFromBackup>(MAX_PENDING_KERNEL_EVENTS)
  let target: { host: TauriHost; kernel: KernelTransport } | null = null
  let pendingError: KernelBootError | null = null
  let pendingRestart = false
  let refreshing = false
  let stopped = false

  const stop = (error: KernelBootError) => {
    if (stopped) return
    stopped = true
    target?.kernel.dispose()
    kernelError.dispatch(error)
  }

  const refreshEndpoint = () => {
    if (!target || stopped || refreshing) return
    refreshing = true
    const { host, kernel } = target
    void host
      .getKernelInfo()
      .then((info) => {
        if (stopped) return
        const restored = normalizeRestoredFromBackup(info.restored_from_backup)
        if (restored) restoredBackup.dispatch(restored)
        kernel.setEndpoint(info.url, info.token)
      })
      .catch((err: unknown) => stop(parseKernelBootError(err)))
      .finally(() => {
        refreshing = false
      })
  }

  return {
    kernelError,
    subscribeRestoredFromBackup: restoredBackup.subscribe,
    onKernelError: (error: KernelBootError) => {
      if (target) stop(error)
      else pendingError = error
    },
    onKernelRestarted: () => {
      if (target) refreshEndpoint()
      else pendingRestart = true
    },
    bind: (host: TauriHost, kernel: KernelTransport, bootRestored: unknown) => {
      target = { host, kernel }
      const restored = normalizeRestoredFromBackup(bootRestored)
      if (restored) restoredBackup.dispatch(restored)
      if (pendingError) stop(pendingError)
      else if (pendingRestart) refreshEndpoint()
    },
    dispose: () => {
      stopped = true
      kernelError.dispose()
      restoredBackup.dispose()
    },
  }
}

// Tauri's `listen()` resolves asynchronously; unsubscribing before it settles must still unlisten.
const subscribeAsync = (register: () => Promise<Unsubscribe>): Unsubscribe => {
  let active = true
  let unlisten: Unsubscribe | null = null
  void register().then(
    (stop) => {
      if (!active) stop()
      else unlisten = stop
    },
    () => undefined
  )
  return () => {
    active = false
    unlisten?.()
    unlisten = null
  }
}

const createStudioHostBridge = (deps: {
  host: TauriHost
  kernel: KernelTransport
  platform: HostPlatform
  focus: FocusAggregator
  channels: Pick<HostEventChannels, 'clicks' | 'navigate' | 'openSettings'>
  uiSettingsListeners: Set<(settings: UiSettings) => void>
}): StudioHostBridge => {
  const { host, kernel, platform, focus, channels, uiSettingsListeners } = deps
  return {
    platform,
    api: {
      ...kernel.api,
      platform,
      getAppInfo: () => host.getAppInfo(),
      pickDirectory: (input) => host.pickDirectory(input),
      openPath: (path) => host.openPath(path),
      openExternal: (url) => host.openExternal(url),
      readClipboardImage: (input) => host.readClipboardImage(input),
      readClipboardText: () => host.readClipboardText(),
      previewClipboardImage: (input) => host.previewClipboardImage(input),
      releaseClipboardImage: (input) => host.releaseClipboardImage(input),
      syncTheme: (theme) => host.syncTheme(theme),
      reportWindowFocus: focus.report,
      onOpenSettings: (callback) => channels.openSettings.subscribe(() => callback()),
      onNotificationNavigate: (callback) => channels.navigate.subscribe(callback),
      voiceGetState: () => host.voiceGetState(),
      voiceStart: () => host.voiceStart(),
      voiceStop: (sessionId) => host.voiceStop(sessionId),
      voiceCancel: (sessionId) => host.voiceCancel(sessionId),
      onVoiceState: (callback) => subscribeAsync(() => host.listenVoiceState(callback)),
    },
    notifications: {
      showNotification: (request) => host.showNotification(request),
      presentBadge: (presentation) => host.presentBadge(presentation),
      // Rust focuses/restores the main window before emitting `host://notification-navigate`.
      focusMainWindow: () => {
        if (typeof window !== 'undefined') window.focus()
      },
      onNotificationClick: channels.clicks.subscribe,
      onWindowFocusChange: focus.subscribe,
      isUnfocused: focus.isUnfocused,
      onUiSettingsChanged: (callback) => {
        uiSettingsListeners.add(callback)
        return () => {
          uiSettingsListeners.delete(callback)
        }
      },
    },
  }
}

/**
 * Boots the Tauri host bridge: subscribes host events, reads `{ url, token }` from
 * `host_get_kernel_info`, connects the renderer directly to Kernel HTTP/WS, and wires the 16 host
 * commands + host events (settings, notification click, guardian error/restart).
 */
export const bootstrapTauriBridge = async (
  options: BootstrapTauriBridgeOptions = {}
): Promise<TauriRuntimeBridge> => {
  const host = await (options.loadHost ?? loadDefaultTauriHost)()
  const uiSettingsListeners = new Set<(settings: UiSettings) => void>()
  const clicks = createBufferedChannel<HostNotificationClick>(MAX_PENDING_CLICKS)
  const navigate = createBufferedChannel<NotificationNavigatePayload>(MAX_PENDING_NAVIGATES)
  const openSettings = createBufferedChannel<null>(MAX_PENDING_OPEN_SETTINGS)
  const guardian = createKernelGuardian()
  const hostEvents = subscribeHostEvents(host, {
    clicks,
    navigate,
    openSettings,
    onKernelError: guardian.onKernelError,
    onKernelRestarted: guardian.onKernelRestarted,
  })

  let kernelInfo: KernelInfo
  try {
    kernelInfo = await host.getKernelInfo()
  } catch (err) {
    hostEvents.abort()
    throw err
  }
  const [unlistenNavigate, unlistenOpenSettings, unlistenKernelError, unlistenKernelRestarted] =
    await hostEvents.settle()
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
  guardian.bind(host, kernel, kernelInfo.restored_from_backup)

  return {
    bridge: createStudioHostBridge({
      host,
      kernel,
      platform,
      focus,
      channels: { clicks, navigate, openSettings },
      uiSettingsListeners,
    }),
    host,
    kernel,
    focus,
    dispatchNavigate: navigate.dispatch,
    onReconnect: kernel.onReconnect,
    subscribeRestoredFromBackup: guardian.subscribeRestoredFromBackup,
    subscribeKernelError: guardian.kernelError.subscribe,
    dispose: () => {
      unlistenNavigate()
      unlistenOpenSettings()
      unlistenKernelError()
      unlistenKernelRestarted()
      clicks.dispose()
      navigate.dispose()
      openSettings.dispose()
      guardian.dispose()
      focus.dispose()
      uiSettingsListeners.clear()
      kernel.dispose()
    },
  }
}

/**
 * User-triggered recovery from a terminal boot error: asks the shell to re-run kernel boot
 * (`host_retry_kernel_boot`), then builds a fresh runtime against the new `{ url, token }`. Rejects
 * with the shell's `{ code, message }` when the retry fails again.
 */
export const retryTauriBridge = async (
  options: BootstrapTauriBridgeOptions = {}
): Promise<TauriRuntimeBridge> => {
  const host = await (options.loadHost ?? loadDefaultTauriHost)()
  await host.retryKernelBoot()
  return bootstrapTauriBridge({ ...options, loadHost: async () => host })
}
