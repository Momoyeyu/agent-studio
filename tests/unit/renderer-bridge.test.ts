import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type {
  AgentStudioBridge,
  HostNotificationClick,
  HostNotificationRequest,
} from '../../src/renderer/src/bridge/index.ts'
import {
  createElectronBridge,
  createTauriBridge,
  detectHostPlatformFromUserAgent,
  normalizeHostPlatform,
  wrapAsyncUnlisten,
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

// Frozen 67-member surface from $TD/tauri-v080/contracts/02-agent-studio-bridge.d.ts @ c19218c.
const FROZEN_BRIDGE_MEMBERS = [
  'platform',
  'getSnapshot',
  'createProject',
  'renameProject',
  'deleteProject',
  'getProjectGitInfo',
  'inspectWorktrees',
  'createTask',
  'renameTask',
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
  'dismissInteraction',
  'markNodeRead',
  'sendMessage',
  'terminalInput',
  'terminalComposing',
  'terminalResize',
  'terminalHistory',
  'setActiveTerminal',
  'upsertPreset',
  'deletePreset',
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
  'previewClipboardImage',
  'releaseClipboardImage',
  'listReports',
  'deleteReport',
  'markReportsRead',
  'onEvent',
] as const

const ON_MEMBERS = ['onNotificationNavigate', 'onOpenSettings', 'onEvent'] as const
const VOID_SEND_MEMBERS = ['reportWindowFocus'] as const

const parsePreloadMemberNames = (): string[] => {
  const source = readFileSync(join(REPO_ROOT, 'src/preload/index.ts'), 'utf8')
  const body = source.slice(
    source.indexOf('const api = {'),
    source.indexOf('export type AgentStudioBridge')
  )
  const stripped = body.replace(/\/\/.*$/gm, '')
  return [...stripped.matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*[:(]/gm)].map((match) => match[1] ?? '')
}

const createFakePreload = (platform: AgentStudioBridge['platform'] = 'darwin') => {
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
  return { preload: record as unknown as AgentStudioBridge, calls, unsubs }
}

describe('bridge Electron adapter & 67-member parity', () => {
  it('matches the frozen 67-member contract and src/preload/index.ts key-for-key', () => {
    expect(FROZEN_BRIDGE_MEMBERS).toHaveLength(67)
    expect(parsePreloadMemberNames().sort()).toEqual([...FROZEN_BRIDGE_MEMBERS].sort())

    const { preload } = createFakePreload('darwin')
    const bridge = createElectronBridge(preload)
    expect(bridge.kind).toBe('electron')
    expect(bridge.platform).toBe('darwin')
    expect(bridge.notifications).toBeNull()
    expect(bridge.api).toBe(preload)
    expect(Object.keys(bridge.api).sort()).toEqual([...FROZEN_BRIDGE_MEMBERS].sort())
  })

  it('delegates every method verbatim and keeps synchronous unsubscribe for all on* streams', async () => {
    const { preload, calls, unsubs } = createFakePreload('win32')
    const { api } = createElectronBridge(preload)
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
    expect(calls).toHaveLength(66)
  })

  it('routes window.agentStudio only through api.ts -> createElectronBridge', () => {
    const apiSource = readFileSync(join(REPO_ROOT, 'src/renderer/src/api.ts'), 'utf8')
    expect(apiSource).toContain('createElectronBridge(window.agentStudio)')
    expect(apiSource).toContain('export const api = hostBridge.api')
    expect(normalizeHostPlatform('darwin')).toBe('darwin')
    expect(normalizeHostPlatform('win32')).toBe('win32')
    expect(normalizeHostPlatform('freebsd')).toBe('linux')
  })
})

describe('tauri bridge placeholder helpers (no @tauri-apps/api)', () => {
  it('wraps Promise<UnlistenFn> into a synchronous, leak-free unsubscribe', async () => {
    const unlisten = vi.fn()
    let resolveListen: ((fn: () => void) => void) | undefined
    const unsubEarly = wrapAsyncUnlisten(
      () =>
        new Promise((resolvePromise) => {
          resolveListen = resolvePromise
        })
    )
    unsubEarly()
    resolveListen?.(unlisten)
    await Promise.resolve()
    await Promise.resolve()
    expect(unlisten).toHaveBeenCalledTimes(1)

    const unlistenLate = vi.fn()
    const unsubLate = wrapAsyncUnlisten(async () => unlistenLate)
    await Promise.resolve()
    unsubLate()
    unsubLate()
    expect(unlistenLate).toHaveBeenCalledTimes(1)

    const unsubRejected = wrapAsyncUnlisten(() => Promise.reject(new Error('listen failed')))
    await Promise.resolve()
    expect(() => unsubRejected()).not.toThrow()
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

describe('RendererDecisionNotificationsController activation by bridge kind', () => {
  it('stays completely inert on the Electron bridge (Main owns notifications)', async () => {
    const { preload, calls } = createFakePreload('darwin')
    const controller = new RendererDecisionNotificationsController(createElectronBridge(preload))
    expect(controller.active).toBe(false)
    await controller.start()
    expect(calls).toEqual([])
    controller.dispose()
  })

  it('drives the shared core through simulated Tauri ports and disposes every subscription', async () => {
    const clock = createManualTimers()
    const { preload } = createFakePreload('darwin')
    const listeners: {
      event?: (event: StudioEvent) => void
      click?: (click: HostNotificationClick) => void
      focus?: (focused: boolean) => void
      settings?: (settings: UiSettings) => void
    } = {}
    const unlistenEvent = vi.fn()
    const unlistenClick = vi.fn()
    const unlistenFocus = vi.fn()
    const unlistenSettings = vi.fn()
    preload.onEvent = vi.fn((cb) => {
      listeners.event = cb
      return unlistenEvent
    })
    preload.getSnapshot = vi.fn(async () => syntheticSnapshot())
    preload.getUiSettings = vi.fn(async () => ({ ...DEFAULT_UI_SETTINGS }))

    const shown: HostNotificationRequest[] = []
    const badges: string[] = []
    const focusMainWindow = vi.fn()
    let unfocused = true
    const bridge = createTauriBridge({
      platform: 'darwin',
      api: preload,
      showNotification: (request) => shown.push(request),
      presentBadge: (presentation) => badges.push(presentation.badgeText),
      focusMainWindow,
      listenNotificationClick: async (handler) => {
        listeners.click = handler
        return unlistenClick
      },
      listenWindowFocus: async (handler) => {
        listeners.focus = handler
        return unlistenFocus
      },
      isUnfocused: () => unfocused,
      onUiSettingsChanged: (cb) => {
        listeners.settings = cb
        return unlistenSettings
      },
    })

    const controller = new RendererDecisionNotificationsController(bridge, {
      now: clock.now,
      timers: clock.timers,
    })
    const navigated: NotificationNavigatePayload[] = []
    const stopNavigate = controller.onNavigate((target) => navigated.push(target))
    expect(controller.active).toBe(true)
    await controller.start()

    listeners.event?.({ type: 'interaction', interaction: escalatedRootInteraction() })
    expect(badges.at(-1)).toBe('1')
    await clock.advance(3_000)
    expect(shown).toEqual([
      {
        batchId: 'batch-1',
        title: '需要你的决策',
        body: 'Synthetic Task · Root\nAllow synthetic command',
      },
    ])

    // Frozen §2.9 payload click path.
    listeners.click?.({ payload: { project_id: 'p1', task_id: 't1', node_id: 'root' } })
    expect(focusMainWindow).toHaveBeenCalledTimes(1)
    expect(navigated).toEqual([{ project_id: 'p1', task_id: 't1', node_id: 'root' }])

    // batchId echo path resolves lazily via the core.
    listeners.click?.({ batchId: 'batch-1' })
    expect(navigated).toHaveLength(2)

    // Settings change through the bridge cancels pending batches.
    listeners.event?.({
      type: 'interaction',
      interaction: { ...escalatedRootInteraction(), id: 'ix-root-2', updated_at: T0 + 10_000 },
    })
    await clock.advance(1_000)
    listeners.settings?.({ ...DEFAULT_UI_SETTINGS, desktop_notifications: false })
    await clock.advance(5_000)
    expect(shown).toHaveLength(1)

    // Focus change through the bridge reaches the core (badge flash/unfocused recomputation).
    unfocused = false
    listeners.focus?.(true)
    expect(badges.at(-1)).toBe('1')

    stopNavigate()
    controller.dispose()
    expect(unlistenEvent).toHaveBeenCalledTimes(1)
    expect(unlistenClick).toHaveBeenCalledTimes(1)
    expect(unlistenFocus).toHaveBeenCalledTimes(1)
    expect(unlistenSettings).toHaveBeenCalledTimes(1)
    expect(clock.pending()).toBe(0)
  })
})
