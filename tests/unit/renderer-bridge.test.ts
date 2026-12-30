import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type {
  AgentStudioBridge,
  HostNotificationClick,
  HostNotificationRequest,
  StudioHostBridge,
  Unsubscribe,
} from '../../src/renderer/src/bridge/index.ts'
import {
  bootstrapTauriBridge,
  createKernelTransport,
  createTauriHost,
  detectHostPlatformFromUserAgent,
  isWKWebViewUserAgent,
  normalizeHostPlatform,
} from '../../src/renderer/src/bridge/index.ts'
import { RendererDecisionNotificationsController } from '../../src/renderer/src/notifications/renderer-decision-notifications.ts'
import type { NotificationTimers } from '../../src/shared/notifications/ports.ts'
import type {
  AgentNode,
  NodeInteractionState,
  NotificationNavigatePayload,
  StudioEvent,
  StudioSnapshot,
  UiSettings,
} from '../../src/shared/types.ts'
import { DEFAULT_UI_SETTINGS } from '../../src/shared/ui-settings.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const flushAll = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

// The original 67-member Tauri bridge contract at c19218c,
// plus `readClipboardText` (0.8.0), `listPresets` (0.8.1 detection) and `installPreset` /
// `listPresetInstalls` (0.8.1 one-click install), `interruptNode` and `sendModelCommand`
// (0.8.2), plus the three project/task members added in 0.8.4.
const FROZEN_BRIDGE_MEMBERS = [
  'platform',
  'getSnapshot',
  'createProject',
  'renameProject',
  'updateProject',
  'deleteProject',
  'getProjectGitInfo',
  'getDirGitInfo',
  'inspectWorktrees',
  'createTask',
  'renameTask',
  'moveTask',
  'setTaskPinned',
  'setTaskArchived',
  'deleteTask',
  'recruit',
  'renameNode',
  'updateNodeSettings',
  'moveNode',
  'startNode',
  'restartNode',
  'deleteNode',
  'setNodeSession',
  'releaseSessionConflict',
  'handoffNode',
  'retryHandoff',
  'dismissHandoff',
  'getSessionHistory',
  'getSessionSources',
  'returnHandoff',
  'getNativeCommands',
  'sendNativeCommand',
  'dismissInteraction',
  'markNodeRead',
  'sendMessage',
  'listUnconfirmedMessages',
  'resendMessage',
  'dismissMessage',
  'steerQueuedMessage',
  'interruptNode',
  'sendModelCommand',
  'terminalInput',
  'terminalComposing',
  'terminalResize',
  'terminalHistory',
  'setActiveTerminal',
  'upsertPreset',
  'deletePreset',
  'listPresets',
  'installPreset',
  'listPresetInstalls',
  'listModels',
  'getSkillStatus',
  'installSkill',
  'getSettings',
  'updateSettings',
  'getUiSettings',
  'updateUiSettings',
  'getNodeViews',
  'setNodeView',
  'subscribeChat',
  'unsubscribeChat',
  'getChatHistory',
  'syncChatDraft',
  'reconcileChatDrafts',
  'getNodeDiffSummary',
  'getNodeDiffFile',
  'listNodeFiles',
  'reportWindowFocus',
  'onNotificationNavigate',
  'getAppInfo',
  'onOpenSettings',
  'syncTheme',
  'getRecoveryStatus',
  'cancelRecovery',
  'retryFailedRecovery',
  'dismissRecovery',
  'pickDirectory',
  'openPath',
  'openExternal',
  'readClipboardImage',
  'readClipboardText',
  'previewClipboardImage',
  'releaseClipboardImage',
  'listReports',
  'deleteReport',
  'markReportsRead',
  'onEvent',
  'voiceGetState',
  'voiceStart',
  'voiceStop',
  'voiceCancel',
  'onVoiceState',
  'getLlmConfig',
  'updateLlmConfig',
  'testLlmConnection',
  'getVoiceSettings',
  'updateVoiceSettings',
  'polishVoiceTranscript',
  'cancelVoicePolish',
] as const

const ON_MEMBERS = ['onNotificationNavigate', 'onOpenSettings', 'onEvent', 'onVoiceState'] as const
const VOID_SEND_MEMBERS = ['reportWindowFocus'] as const

const createFakeBridgeApi = (platform: AgentStudioBridge['platform'] = 'darwin') => {
  const calls: Array<{ name: string; args: unknown[] }> = []
  const unsubs: Record<string, ReturnType<typeof vi.fn>> = {}
  const record: Record<string, unknown> = { platform }
  for (const name of FROZEN_BRIDGE_MEMBERS) {
    if (name === 'platform') continue
    if ((ON_MEMBERS as readonly string[]).includes(name)) {
      const unsub = vi.fn()
      unsubs[name] = unsub
      record[name] = vi.fn((cb: unknown) => {
        calls.push({ name, args: [cb] })
        return unsub
      })
      continue
    }
    if ((VOID_SEND_MEMBERS as readonly string[]).includes(name)) {
      record[name] = vi.fn((...args: unknown[]) => {
        calls.push({ name, args })
      })
      continue
    }
    record[name] = vi.fn((...args: unknown[]) => {
      calls.push({ name, args })
      return Promise.resolve({ from: name, args })
    })
  }
  return { bridgeApi: record as unknown as AgentStudioBridge, calls, unsubs }
}

type FrozenMember = (typeof FROZEN_BRIDGE_MEMBERS)[number]
// Compile-time exact key parity between `AgentStudioBridge` (host-bridge.ts) and the frozen contract.
const BRIDGE_TYPE_KEY_PARITY: [
  Exclude<FrozenMember, keyof AgentStudioBridge>,
  Exclude<keyof AgentStudioBridge, FrozenMember>,
] extends [never, never]
  ? true
  : never = true

const createMinimalHostBridge = (
  bridgeApi: AgentStudioBridge,
  platform: 'darwin' | 'win32' | 'linux'
): StudioHostBridge => ({
  platform,
  api: bridgeApi,
  notifications: {
    showNotification: vi.fn(),
    presentBadge: vi.fn(),
    focusMainWindow: vi.fn(),
    onNotificationClick: () => () => undefined,
    onWindowFocusChange: () => () => undefined,
    isUnfocused: () => false,
    onUiSettingsChanged: () => () => undefined,
  },
})

describe('bridge 100-member parity & api.ts surface', () => {
  it('exposes the exact 100-member AgentStudioBridge surface through StudioHostBridge', () => {
    expect(BRIDGE_TYPE_KEY_PARITY).toBe(true)
    expect(FROZEN_BRIDGE_MEMBERS).toHaveLength(100)
    const { bridgeApi } = createFakeBridgeApi('darwin')
    const bridge = createMinimalHostBridge(bridgeApi, 'darwin')
    expect(bridge.platform).toBe('darwin')
    expect(bridge.notifications).toBeDefined()
    expect(bridge.api).toBe(bridgeApi)
    expect(Object.keys(bridge.api).sort()).toEqual([...FROZEN_BRIDGE_MEMBERS].sort())
  })

  it('composes the real bootstrapTauriBridge api (78 RPC + 4 WS + 18 host) to the exact 100 keys', async () => {
    const host = createTauriHost(
      (async (command: string) =>
        command === 'host_get_kernel_info'
          ? { url: 'http://127.0.0.1:41999', token: 'a'.repeat(64) }
          : undefined) as never,
      (async () => () => undefined) as never
    )
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => host,
      createKernel: (opts) =>
        createKernelTransport({
          ...opts,
          autoConnect: false,
          fetchFn: (async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ok: true }),
          })) as never,
        }),
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15',
      initialFocus: { focused: true, visible: true },
    })
    expect(Object.keys(runtime.bridge.api).sort()).toEqual([...FROZEN_BRIDGE_MEMBERS].sort())
    runtime.dispose()
  })

  it('delegates every method verbatim and keeps synchronous unsubscribe for all on* streams', async () => {
    const { bridgeApi, calls, unsubs } = createFakeBridgeApi('win32')
    const { api } = createMinimalHostBridge(bridgeApi, 'win32')
    expect(api.platform).toBe('win32')

    for (const name of FROZEN_BRIDGE_MEMBERS) {
      if (name === 'platform') continue
      const fn = (api as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>)[
        name
      ]
      if (!fn) throw new Error(`missing bridge member: ${name}`)
      if ((ON_MEMBERS as readonly string[]).includes(name)) {
        const unsub = fn(vi.fn())
        expect(typeof unsub, name).toBe('function')
        ;(unsub as () => void)()
        expect(unsubs[name]).toHaveBeenCalledTimes(1)
        continue
      }
      const result = fn('arg-1', 'arg-2')
      if ((VOID_SEND_MEMBERS as readonly string[]).includes(name)) {
        expect(result, name).toBeUndefined()
      } else {
        await expect(result as Promise<unknown>, name).resolves.toEqual({
          from: name,
          args: ['arg-1', 'arg-2'],
        })
      }
    }
    expect(calls).toHaveLength(FROZEN_BRIDGE_MEMBERS.length - 1)
  })

  it('api.ts always uses the lazy Tauri proxy and keeps its export names without window.agentStudio', () => {
    const apiSource = readFileSync(join(REPO_ROOT, 'src/renderer/src/api.ts'), 'utf8')
    expect(apiSource).toContain('export const api: AgentStudioBridge = createLazyTauriApi()')
    expect(apiSource).toContain('export const installHostBridge = setHostBridge')
    expect(apiSource).toContain('export { getHostBridge }')
    expect(apiSource).not.toMatch(/agentStudio|createElectronBridge|electronBridge|isTauriRuntime/)
    expect(normalizeHostPlatform('darwin')).toBe('darwin')
    expect(normalizeHostPlatform('win32')).toBe('win32')
    expect(normalizeHostPlatform('freebsd')).toBe('linux')
  })
})

describe('host bridge local subscriptions & platform helpers (no @tauri-apps/api)', () => {
  it('returns synchronous, immediate, idempotent unsubscribers for local host subscriptions', async () => {
    const listeners = new Map<string, (event: { payload: unknown }) => void>()
    const host = createTauriHost(
      (async (command: string) =>
        command === 'host_get_kernel_info'
          ? { url: 'http://127.0.0.1:41999', token: 'b'.repeat(64) }
          : undefined) as never,
      (async (event: string, handler: (event: { payload: unknown }) => void) => {
        listeners.set(event, handler)
        return () => {
          listeners.delete(event)
        }
      }) as never
    )
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => host,
      createKernel: (opts) =>
        createKernelTransport({
          ...opts,
          autoConnect: false,
          fetchFn: (async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, data: { ...DEFAULT_UI_SETTINGS, dock_badge: false } }),
          })) as never,
        }),
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15',
      initialFocus: { focused: true, visible: true },
    })
    const { notifications, api } = runtime.bridge
    const onClick = vi.fn()
    const onFocus = vi.fn()
    const onSettings = vi.fn()
    const stopClick = notifications.onNotificationClick(onClick)
    const stopFocus = notifications.onWindowFocusChange(onFocus)
    const stopSettings = notifications.onUiSettingsChanged(onSettings)
    expect(typeof stopClick).toBe('function')
    expect(typeof stopFocus).toBe('function')
    expect(typeof stopSettings).toBe('function')

    const emitClick = () =>
      listeners.get('host://notification-navigate')?.({ payload: { batchId: 'b-1' } })
    emitClick()
    api.reportWindowFocus(false, true)
    await api.updateUiSettings({ dock_badge: false })
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onFocus).toHaveBeenCalledWith(false)
    expect(onSettings).toHaveBeenCalledWith({ ...DEFAULT_UI_SETTINGS, dock_badge: false })

    stopClick()
    stopClick()
    stopFocus()
    stopSettings()
    emitClick()
    api.reportWindowFocus(true, true)
    await api.updateUiSettings({ dock_badge: true })
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onFocus).toHaveBeenCalledTimes(1)
    expect(onSettings).toHaveBeenCalledTimes(1)
    runtime.dispose()
  })

  it('detects host platform from WKWebView and WebView2 user agents', () => {
    expect(
      detectHostPlatformFromUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'
      )
    ).toBe('darwin')
    expect(
      detectHostPlatformFromUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0'
      )
    ).toBe('win32')
    expect(
      detectHostPlatformFromUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15')
    ).toBe('linux')
  })

  it('detects WKWebView by AppleWebKit without Chrome/ (Electron and WebView2 are false)', () => {
    const cases: Array<[string, boolean]> = [
      [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
        true,
      ],
      [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15',
        true,
      ],
      [
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) agent-studio/0.8.0 Chrome/142.0.0.0 Electron/43.7.7 Safari/537.36',
        false,
      ],
      [
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        false,
      ],
      ['', false],
    ]
    for (const [ua, expected] of cases) {
      expect(isWKWebViewUserAgent(ua), ua).toBe(expected)
    }
  })
})

const T0 = 1_800_000_000_000

const createManualTimers = () => {
  let current = T0
  let seq = 0
  const queue = new Map<number, { at: number; fn: () => void }>()
  const timers: NotificationTimers = {
    setTimeout: (fn, ms) => {
      seq += 1
      queue.set(seq, { at: current + Math.max(0, ms), fn })
      return seq
    },
    clearTimeout: (handle) => {
      queue.delete(handle as number)
    },
  }
  const advance = async (ms: number) => {
    const target = current + ms
    for (;;) {
      let nextId: number | null = null
      let nextAt = Number.POSITIVE_INFINITY
      for (const [id, item] of queue) {
        if (item.at <= target && item.at < nextAt) {
          nextAt = item.at
          nextId = id
        }
      }
      if (nextId === null) break
      const item = queue.get(nextId)
      queue.delete(nextId)
      current = Math.max(current, nextAt)
      item?.fn()
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
    }
    current = target
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
  }
  return { timers, now: () => current, advance, pending: () => queue.size }
}

const syntheticSnapshot = (): StudioSnapshot =>
  ({
    projects: [{ id: 'p1', name: 'Synthetic Project', root_dir: '/synthetic/p1' }],
    tasks: [{ id: 't1', project_id: 'p1', name: 'Synthetic Task', root_node_id: 'root' }],
    nodes: [
      {
        id: 'root',
        task_id: 't1',
        parent_id: null,
        name: 'Root',
        role: 'leader',
        status: 'running',
        unread_count: 0,
      } as AgentNode,
    ],
    presets: [],
    interactions: [],
  }) as unknown as StudioSnapshot

const escalatedRootInteraction = (): NodeInteractionState => ({
  id: 'ix-root',
  task_id: 't1',
  node_id: 'root',
  kind: 'permission',
  label: 'Allow synthetic command',
  excerpt: 'Allow?',
  detected_at: T0,
  updated_at: T0,
  notified_parent_at: null,
  escalated_to_user: true,
  escalation_note: null,
})

const createTauriHarness = (
  overrides: {
    getSnapshot?: () => Promise<StudioSnapshot>
    onNotificationClick?: (callback: (click: HostNotificationClick) => void) => Unsubscribe
    showNotification?: (request: HostNotificationRequest) => void
    unlistenFocus?: () => void
  } = {}
) => {
  const clock = createManualTimers()
  const { bridgeApi } = createFakeBridgeApi('darwin')
  const listeners: {
    event?: (event: StudioEvent) => void
    click?: (click: HostNotificationClick) => void
    focus?: (focused: boolean) => void
    settings?: (settings: UiSettings) => void
  } = {}
  const unlisten = {
    event: vi.fn(),
    click: vi.fn(),
    focus: vi.fn(overrides.unlistenFocus),
    settings: vi.fn(),
  }
  bridgeApi.onEvent = vi.fn((cb) => {
    listeners.event = cb
    return unlisten.event
  })
  bridgeApi.getSnapshot = vi.fn(overrides.getSnapshot ?? (async () => syntheticSnapshot()))
  bridgeApi.getUiSettings = vi.fn(async () => ({ ...DEFAULT_UI_SETTINGS }))
  const shown: HostNotificationRequest[] = []
  const badges: string[] = []
  const focusMainWindow = vi.fn()
  const state = { unfocused: true }
  const bridge: StudioHostBridge = {
    platform: 'darwin',
    api: bridgeApi,
    notifications: {
      showNotification: overrides.showNotification ?? ((request) => shown.push(request)),
      presentBadge: (presentation) => badges.push(presentation.badgeText),
      focusMainWindow,
      onNotificationClick:
        overrides.onNotificationClick ??
        ((callback) => {
          listeners.click = callback
          return unlisten.click
        }),
      onWindowFocusChange: (callback) => {
        listeners.focus = callback
        return unlisten.focus
      },
      isUnfocused: () => state.unfocused,
      onUiSettingsChanged: (cb) => {
        listeners.settings = cb
        return unlisten.settings
      },
    },
  }
  return { clock, bridgeApi, listeners, unlisten, shown, badges, focusMainWindow, state, bridge }
}

describe('RendererDecisionNotificationsController', () => {
  it('drives the shared core through simulated Tauri ports with a single navigation channel', async () => {
    const h = createTauriHarness()
    const navigated: NotificationNavigatePayload[] = []
    const controller = new RendererDecisionNotificationsController(h.bridge, {
      now: h.clock.now,
      timers: h.clock.timers,
      onNavigate: (target) => navigated.push(target),
    })
    expect(controller.active).toBe(true)
    await controller.start()

    h.listeners.event?.({ type: 'interaction', interaction: escalatedRootInteraction() })
    expect(h.badges.at(-1)).toBe('1')
    await h.clock.advance(3_000)
    expect(h.shown).toHaveLength(1)
    expect(h.shown[0]).toMatchObject({
      title: '需要你的决策',
      body: 'Synthetic Task · Root\nAllow synthetic command',
      payload: { project_id: 'p1', task_id: 't1', node_id: 'root' },
    })
    const batchId = h.shown[0]?.batchId ?? ''
    expect(batchId.length).toBeGreaterThan(8)

    // Frozen §2.9 payload click: focus + focus sync only (UI navigation arrives via api.onNotificationNavigate).
    h.listeners.click?.({ payload: { project_id: 'p1', task_id: 't1', node_id: 'root' } })
    expect(h.focusMainWindow).toHaveBeenCalledTimes(1)
    expect(navigated).toEqual([])

    // Unknown / evicted batchId still focuses the window.
    h.listeners.click?.({ batchId: 'unknown-batch' })
    expect(h.focusMainWindow).toHaveBeenCalledTimes(2)
    expect(navigated).toEqual([])

    // batchId-only echo resolves lazily through the core and emits once on onNavigate.
    h.listeners.click?.({ batchId })
    expect(h.focusMainWindow).toHaveBeenCalledTimes(3)
    expect(navigated).toEqual([{ project_id: 'p1', task_id: 't1', node_id: 'root' }])

    // Settings change through the bridge cancels pending batches.
    h.listeners.event?.({
      type: 'interaction',
      interaction: { ...escalatedRootInteraction(), id: 'ix-root-2', updated_at: T0 + 10_000 },
    })
    await h.clock.advance(1_000)
    h.listeners.settings?.({ ...DEFAULT_UI_SETTINGS, desktop_notifications: false })
    await h.clock.advance(5_000)
    expect(h.shown).toHaveLength(1)

    h.state.unfocused = false
    h.listeners.focus?.(true)
    expect(h.badges.at(-1)).toBe('1')

    controller.dispose()
    for (const fn of Object.values(h.unlisten)) expect(fn).toHaveBeenCalledTimes(1)
    expect(h.clock.pending()).toBe(0)
  })

  it('rolls back earlier subscriptions when a later subscribe throws synchronously', async () => {
    const h = createTauriHarness()
    const ports = h.bridge.notifications
    if (!ports) throw new Error('expected tauri notification ports')
    const throwingBridge = {
      ...h.bridge,
      notifications: {
        ...ports,
        onUiSettingsChanged: () => {
          throw new Error('synthetic sync subscribe failure')
        },
      },
    }
    const controller = new RendererDecisionNotificationsController(throwingBridge, {
      now: h.clock.now,
      timers: h.clock.timers,
    })
    await expect(controller.start()).rejects.toThrow('synthetic sync subscribe failure')
    await flushAll()
    // Subscriptions registered before the throw are rolled back; later ones are never created.
    expect(h.unlisten.event).toHaveBeenCalledTimes(1)
    expect(h.unlisten.focus).toHaveBeenCalledTimes(1)
    expect(h.listeners.click).toBeUndefined()
    expect(h.unlisten.click).not.toHaveBeenCalled()
    expect(h.clock.pending()).toBe(0)
  })

  it('rolls back earlier subscriptions when onNotificationClick throws synchronously', async () => {
    const h = createTauriHarness({
      onNotificationClick: () => {
        throw new Error('synthetic sync click subscribe failure')
      },
    })
    const controller = new RendererDecisionNotificationsController(h.bridge, {
      now: h.clock.now,
      timers: h.clock.timers,
    })
    await expect(controller.start()).rejects.toThrow('synthetic sync click subscribe failure')
    controller.dispose()
    await flushAll()
    expect(h.unlisten.event).toHaveBeenCalledTimes(1)
    expect(h.unlisten.focus).toHaveBeenCalledTimes(1)
    expect(h.unlisten.settings).toHaveBeenCalledTimes(1)
    expect(h.unlisten.click).not.toHaveBeenCalled()
    expect(h.clock.pending()).toBe(0)
  })

  it('disposes the core and remaining unsubscribers even if one unsubscriber throws', async () => {
    const h = createTauriHarness({
      unlistenFocus: () => {
        throw new Error('synthetic unlisten failure')
      },
    })
    const controller = new RendererDecisionNotificationsController(h.bridge, {
      now: h.clock.now,
      timers: h.clock.timers,
    })
    await controller.start()
    h.listeners.event?.({ type: 'interaction', interaction: escalatedRootInteraction() })
    expect(h.clock.pending()).toBeGreaterThan(0)
    const badgesBefore = h.badges.length

    expect(() => controller.dispose()).not.toThrow()
    expect(h.unlisten.event).toHaveBeenCalledTimes(1)
    expect(h.unlisten.settings).toHaveBeenCalledTimes(1)
    expect(h.unlisten.click).toHaveBeenCalledTimes(1)
    expect(h.clock.pending()).toBe(0)
    await h.clock.advance(5_000)
    expect(h.badges.length).toBe(badgesBefore)
  })

  it('rehydrates on kernel boot_id change and retries after a failed initial snapshot', async () => {
    let bootId = 'boot-1'
    let failFirst = true
    const h = createTauriHarness({
      getSnapshot: async () => {
        if (failFirst) {
          failFirst = false
          throw new Error('synthetic snapshot failure')
        }
        return { ...syntheticSnapshot(), kernel_boot_id: bootId }
      },
    })
    const controller = new RendererDecisionNotificationsController(h.bridge, {
      now: h.clock.now,
      timers: h.clock.timers,
      hydrationRetryDelaysMs: [500],
    })
    await controller.start()
    expect(h.bridgeApi.getSnapshot).toHaveBeenCalledTimes(1)

    // Buffered before hydration; flushed once the retry succeeds.
    h.listeners.event?.({ type: 'interaction', interaction: escalatedRootInteraction() })
    await h.clock.advance(500)
    expect(h.bridgeApi.getSnapshot).toHaveBeenCalledTimes(2)
    await h.clock.advance(3_000)
    expect(h.shown).toHaveLength(1)

    bootId = 'boot-2'
    h.listeners.event?.({
      type: 'terminal',
      node_id: 'root',
      data: 'x',
      end_offset: 1,
      boot_id: 'boot-2',
    })
    await flushAll()
    expect(h.bridgeApi.getSnapshot).toHaveBeenCalledTimes(3)
    controller.dispose()
  })

  it('serializes overlapping rehydrates so an older snapshot never overwrites a newer one', async () => {
    const slow: { release?: (snapshot: StudioSnapshot) => void } = {}
    let calls = 0
    let inFlight = 0
    let maxInFlight = 0
    const h = createTauriHarness({
      getSnapshot: () => {
        calls += 1
        if (calls === 1) return Promise.resolve(syntheticSnapshot())
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        const finish = (snapshot: StudioSnapshot) => {
          inFlight -= 1
          return snapshot
        }
        if (calls === 2) {
          return new Promise<StudioSnapshot>((resolve) => {
            slow.release = (snapshot) => resolve(finish(snapshot))
          })
        }
        return Promise.resolve(finish(syntheticSnapshot()))
      },
    })
    const controller = new RendererDecisionNotificationsController(h.bridge, {
      now: h.clock.now,
      timers: h.clock.timers,
    })
    await controller.start()
    expect(calls).toBe(1)

    const first = controller.rehydrate()
    // Coalesced: arrives before the first fetch starts, so no extra snapshot is needed.
    void controller.rehydrate()
    await flushAll()
    expect(calls).toBe(2)
    // Arrives while call #2 is in flight: must schedule exactly one serialized follow-up (call #3).
    const second = controller.rehydrate()
    await flushAll()
    expect(calls).toBe(2)
    slow.release?.(syntheticSnapshot())
    await Promise.all([first, second])
    expect(calls).toBe(3)
    expect(maxInFlight).toBe(1)
    controller.dispose()
  })

  it('generates unique default batchIds across instances and survives throwing host ports', async () => {
    const ids: string[] = []
    for (let i = 0; i < 2; i += 1) {
      const h = createTauriHarness({
        showNotification: (request) => {
          ids.push(request.batchId)
          throw new Error('synthetic host show failure')
        },
      })
      const controller = new RendererDecisionNotificationsController(h.bridge, {
        now: h.clock.now,
        timers: h.clock.timers,
      })
      await controller.start()
      h.listeners.event?.({ type: 'interaction', interaction: escalatedRootInteraction() })
      await expect(h.clock.advance(3_000)).resolves.toBeUndefined()
      controller.dispose()
    }
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })
})
