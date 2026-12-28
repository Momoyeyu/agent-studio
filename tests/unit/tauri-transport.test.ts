import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { shouldBlockRefreshShortcut } from '../../src/renderer/src/bridge/refresh-guard.ts'
import {
  shouldCaptureSettingsShortcut,
  shouldDeferSettingsShortcutToNativeMenu,
  shouldRenderTauriWindowControls,
} from '../../src/renderer/src/bridge/runtime.ts'
import {
  createTauriHost,
  normalizeNotificationClick,
  parseKernelBootError,
} from '../../src/renderer/src/bridge/tauri-host.ts'
import { bootstrapTauriBridge } from '../../src/renderer/src/bridge/tauri-transport.ts'
import { RendererDecisionNotificationsController } from '../../src/renderer/src/notifications/renderer-decision-notifications.ts'
import type { BadgePresentation } from '../../src/shared/notifications/badge-presentation.ts'
import { DecisionNotificationsCore } from '../../src/shared/notifications/decision-notifications-core.ts'
import type { NotificationTimers } from '../../src/shared/notifications/ports.ts'
import type { StudioEvent, StudioSnapshot } from '../../src/shared/types.ts'
import { DEFAULT_UI_SETTINGS } from '../../src/shared/ui-settings.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readRepo = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8')

const flushAll = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

const createHostHarness = (
  responder: (command: string, args: Record<string, unknown> | undefined) => unknown = () =>
    undefined
) => {
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = []
  const listeners = new Map<string, (event: { payload: unknown }) => void>()
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args })
    return responder(command, args)
  })
  const listen = vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
  return {
    host: createTauriHost(
      invoke as unknown as Parameters<typeof createTauriHost>[0],
      listen as unknown as Parameters<typeof createTauriHost>[1]
    ),
    calls,
    listeners,
    invoke,
  }
}

describe('tauri-host command wrappers & boot error parsing', () => {
  const badge = (overrides: Partial<BadgePresentation> = {}): BadgePresentation => ({
    badgeCount: 0,
    badgeText: '',
    title: 'Agent Studio',
    bounce: false,
    flash: null,
    ...overrides,
  })

  it('suppresses 540 repeated metadata badge IPCs after the initial success', async () => {
    const h = createHostHarness()
    const nodes = Array.from({ length: 9 }, (_, index) => ({
      id: `n-${index}`,
      task_id: 't1',
      parent_id: null,
      status: 'idle',
    })) as StudioSnapshot['nodes']
    const core = new DecisionNotificationsCore({
      platform: 'darwin',
      getSnapshot: async () =>
        ({ projects: [], tasks: [], nodes, presets: [], interactions: [] }) as StudioSnapshot,
      getUiSettings: async () => DEFAULT_UI_SETTINGS,
      listReports: async () => ({ items: [] }),
      isUnfocused: () => true,
      showNotification: vi.fn(),
      presentBadge: h.host.presentBadge,
      onNavigate: vi.fn(),
    })
    await core.start()
    await flushAll()
    expect(h.calls).toHaveLength(1)
    for (let tick = 0; tick < 60; tick += 1) {
      for (const node of nodes) {
        node.status = node.status === 'idle' ? 'running' : 'idle'
        core.handleEvent({ type: 'nodes', task_id: 't1', nodes: [...nodes] })
      }
    }
    await flushAll()
    expect(h.calls).toHaveLength(1)
    for (let frame = 1; frame <= 3600; frame += 1) {
      core.handleEvent({ type: 'terminal', node_id: 'n-0', data: 'x', end_offset: frame })
    }
    expect(h.calls).toHaveLength(1)
    core.dispose()
  })

  it('preserves changes, bounce, flash tri-state, and the first request of a rebuilt host', async () => {
    const h = createHostHarness()
    const present = async (presentation: BadgePresentation) => {
      h.host.presentBadge(presentation)
      await flushAll()
    }
    const one = badge({ badgeCount: 1, badgeText: '1', title: '(1) Agent Studio' })
    const many = badge({ badgeText: '99+', title: '(99+) Agent Studio' })
    await present(badge())
    await present(one)
    await present({ ...one, bounce: true })
    await present({ ...one, bounce: true })
    await present(one)
    await present(many)
    await present(many)
    await present(badge())
    expect(h.calls.map((call) => call.args)).toEqual([
      badge(),
      one,
      { ...one, bounce: true },
      { ...one, bounce: true },
      many,
      badge(),
    ])
    const flash = badge({ badgeCount: 1, title: '(1) Agent Studio', flash: true })
    await present(flash)
    await present(flash)
    await present({ ...flash, flash: null })
    await present({ ...flash, flash: null })
    await present({ ...flash, flash: false })
    await present({ ...flash, flash: false })
    expect(h.calls.slice(-4).map((call) => call.args?.flash)).toEqual([true, true, null, false])
    const rebuilt = createHostHarness()
    rebuilt.host.presentBadge({ ...flash, flash: false })
    expect(rebuilt.calls).toHaveLength(1)
  })

  it('retries failed badge presents and never skips a return to an earlier value in flight', async () => {
    const failed = createHostHarness(() => Promise.reject(new Error('synthetic IPC failure')))
    failed.host.presentBadge(badge())
    await flushAll()
    failed.host.presentBadge(badge())
    await flushAll()
    expect(failed.calls).toHaveLength(2)

    const gate = Promise.withResolvers<void>()
    let invocationCount = 0
    const h = createHostHarness(() => (++invocationCount === 2 ? gate.promise : undefined))
    h.host.presentBadge(badge())
    await flushAll()
    h.host.presentBadge(badge({ badgeCount: 1, badgeText: '1', title: '(1) Agent Studio' }))
    h.host.presentBadge(badge())
    await flushAll()
    expect(h.calls).toHaveLength(3)
    gate.resolve()
    await flushAll()
    h.host.presentBadge(badge())
    await flushAll()
    // The older request finished out of order, so allow one corrective sync.
    expect(h.calls).toHaveLength(4)
    h.host.presentBadge(badge())
    await flushAll()
    expect(h.calls).toHaveLength(4)
  })

  it('parses plain-object { code, message } rejections from host_get_kernel_info', () => {
    for (const code of [
      'node_not_found',
      'kernel_locked',
      'ready_timeout',
      'spawn_failed',
    ] as const) {
      expect(parseKernelBootError({ code, message: `m-${code}` })).toEqual({
        code,
        message: `m-${code}`,
      })
    }
    expect(parseKernelBootError({ code: 'weird', message: 'x' }).code).toBe('spawn_failed')
    expect(parseKernelBootError(new Error('boom'))).toEqual({
      code: 'spawn_failed',
      message: 'boom',
    })
  })

  it('normalizes both NotificationNavigatePayload and { batchId } click shapes', () => {
    const payload = { project_id: 'p1', task_id: 't1', node_id: 'n1' }
    expect(normalizeNotificationClick(payload)).toEqual({ payload })
    expect(normalizeNotificationClick({ batchId: 'b-1' })).toEqual({ batchId: 'b-1' })
    expect(normalizeNotificationClick({ ...payload, batchId: 'b-1' })).toEqual({
      payload,
      batchId: 'b-1',
    })
    expect(normalizeNotificationClick(null)).toBeNull()
    expect(normalizeNotificationClick({ batchId: '' })).toBeNull()
  })

  it('normalizes missing or blank project_id to null and requires task_id and node_id', () => {
    const independent = { project_id: null, task_id: 't-ind', node_id: 'n-ind' }
    for (const project_id of [undefined, null, '', '   ', 42]) {
      expect(
        normalizeNotificationClick({
          batchId: 'b-ind',
          project_id,
          task_id: 't-ind',
          node_id: 'n-ind',
        })
      ).toEqual({ payload: independent, batchId: 'b-ind' })
    }
    expect(normalizeNotificationClick({ task_id: 't-ind', node_id: 'n-ind' })).toEqual({
      payload: independent,
    })
    for (const missing of [
      { project_id: 'p1', node_id: 'n1' },
      { project_id: 'p1', task_id: 't1' },
      { project_id: 'p1', task_id: '', node_id: 'n1' },
      { project_id: 'p1', task_id: 't1', node_id: '  ' },
    ]) {
      expect(normalizeNotificationClick(missing)).toBeNull()
      expect(normalizeNotificationClick({ ...missing, batchId: 'b-1' })).toEqual({
        batchId: 'b-1',
      })
    }
  })

  it('uses frozen camelCase command keys, tri-state flash, and safe fallbacks', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_pick_directory') return { canceled: false, path: null }
      if (command === 'host_open_external') return true
      if (command === 'host_get_notification_permission') return 'denied'
      if (command === 'host_request_notification_permission') return 'granted'
      if (command === 'host_preview_clipboard_image') throw new Error('missing')
      return undefined
    })
    expect(await h.host.pickDirectory({ defaultPath: '/synthetic' })).toEqual({ canceled: true })
    expect(await h.host.openExternal('javascript:alert(1)')).toBe(false)
    expect(h.calls.some((c) => c.command === 'host_open_external')).toBe(false)
    expect(await h.host.openExternal('  https://example.com/docs  ')).toBe(true)
    expect(await h.host.previewClipboardImage({ filePath: '/synthetic/a.png' })).toEqual({
      dataUrl: null,
    })
    const failing = createHostHarness(() => {
      throw new Error('clipboard unavailable')
    })
    expect(await failing.host.readClipboardImage({ taskId: 't1' })).toEqual({ hasImage: false })
    expect(await failing.host.readClipboardText()).toBe('')
    const withText = createHostHarness((command) =>
      command === 'host_read_clipboard_text' ? 'native text' : undefined
    )
    expect(await withText.host.readClipboardText()).toBe('native text')
    expect(
      withText.calls.find((c) => c.command === 'host_read_clipboard_text')?.args
    ).toBeUndefined()
    h.host.presentBadge({
      badgeCount: 0,
      badgeText: '99+',
      title: '(99+) App',
      bounce: false,
      flash: null,
    })
    h.host.showNotification({ batchId: 'b1', title: 'T', body: 'B' })
    h.host.windowMinimize()
    h.host.windowToggleMaximize()
    h.host.windowClose()
    expect(await h.host.getNotificationPermission()).toBe('denied')
    expect(await h.host.requestNotificationPermission()).toBe('granted')

    const byCmd = new Map(h.calls.map((c) => [c.command, c.args]))
    expect(byCmd.get('host_pick_directory')).toEqual({ title: null, defaultPath: '/synthetic' })
    expect(byCmd.get('host_open_external')).toEqual({ url: 'https://example.com/docs' })
    expect(byCmd.get('host_preview_clipboard_image')).toEqual({ filePath: '/synthetic/a.png' })
    expect(failing.calls.find((c) => c.command === 'host_read_clipboard_image')?.args).toEqual({
      taskId: 't1',
    })
    expect(byCmd.get('host_present_badge')).toEqual({
      badgeCount: 0,
      badgeText: '99+',
      title: '(99+) App',
      bounce: false,
      flash: null,
    })
    expect(byCmd.get('host_show_notification')).toEqual({ batchId: 'b1', title: 'T', body: 'B' })
    expect(byCmd.get('host_show_notification')).not.toHaveProperty('payload')
    h.host.showNotification({
      batchId: 'b2',
      title: 'T2',
      body: 'B2',
      payload: { project_id: 'p1', task_id: 't1', node_id: 'n1' },
    })
    await flushAll()
    expect(h.calls.filter((c) => c.command === 'host_show_notification').at(-1)?.args).toEqual({
      batchId: 'b2',
      title: 'T2',
      body: 'B2',
      payload: { project_id: 'p1', task_id: 't1', node_id: 'n1' },
    })
    for (const cmd of [
      'host_window_minimize',
      'host_window_toggle_maximize',
      'host_window_close',
    ]) {
      expect(byCmd.has(cmd)).toBe(true)
    }
    expect(
      h.calls.find((c) => c.command === 'host_request_notification_permission')?.args
    ).toBeUndefined()
  })

  it('normalizes host_request_notification_permission results and falls back on invoke failure', async () => {
    for (const [raw, expected] of [
      ['granted', 'granted'],
      ['denied', 'denied'],
      ['default', 'default'],
      ['not-determined', 'default'],
      [null, 'default'],
      [42, 'default'],
      [{ status: 'granted' }, 'default'],
    ] as const) {
      const h = createHostHarness(() => raw)
      expect(await h.host.requestNotificationPermission()).toBe(expected)
      expect(h.calls).toEqual([
        { command: 'host_request_notification_permission', args: undefined },
      ])
    }

    const failing = createHostHarness(() => {
      throw new Error('host unavailable')
    })
    expect(await failing.host.requestNotificationPermission()).toBe('default')

    vi.stubGlobal('window', { Notification: { permission: 'denied' } })
    try {
      expect(await failing.host.requestNotificationPermission()).toBe('denied')
      expect(await failing.host.getNotificationPermission()).toBe('denied')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('normalizes canceled pickDirectory results and trimmed external URLs', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_pick_directory') return { canceled: true, path: '/should-drop' }
      if (command === 'host_open_external') return true
      return undefined
    })
    expect(await h.host.pickDirectory()).toEqual({ canceled: true })
    await h.host.openExternal(' https://example.com/a b ')
    const byCmd = new Map(h.calls.map((c) => [c.command, c.args]))
    expect(byCmd.get('host_open_external')).toEqual({ url: 'https://example.com/a%20b' })
  })
})

describe('bootstrapTauriBridge', () => {
  const createFakeKernel = () => {
    const uiHooks: Array<(s: typeof DEFAULT_UI_SETTINGS) => void> = []
    const reconnects: Array<() => void> = []
    const dispose = vi.fn()
    const api = {
      getSnapshot: vi.fn(),
      updateUiSettings: vi.fn(async (patch: Record<string, unknown>) => {
        const next = { ...DEFAULT_UI_SETTINGS, ...patch }
        for (const hook of uiHooks) hook(next)
        return next
      }),
    }
    const createKernel = vi.fn(
      (opts: { onUiSettingsChanged?: (s: typeof DEFAULT_UI_SETTINGS) => void }) => {
        if (opts.onUiSettingsChanged) uiHooks.push(opts.onUiSettingsChanged)
        return {
          api,
          onReconnect: (cb: () => void) => {
            reconnects.push(cb)
            return () => undefined
          },
          dispose,
        }
      }
    )
    return { createKernel, api, dispose }
  }

  it('composes the bridge, routes notification clicks on a single channel, and buffers early navigations', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_get_kernel_info')
        return { url: 'http://127.0.0.1:41000', token: 't'.repeat(64) }
      if (command === 'host_read_clipboard_text') return 'wired text'
      if (command === 'host_get_app_info') {
        return {
          version: '0.8.0',
          display_version: '0.8.0-beta.abc1234',
          channel: 'beta',
          app_name: 'Agent Studio Beta',
          platform: 'win32',
        }
      }
      return undefined
    })
    const kernel = createFakeKernel()
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: kernel.createKernel as never,
      userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15',
      initialFocus: { focused: true, visible: true },
    })

    // host_get_app_info corrects UA-derived platform.
    expect(runtime.bridge.platform).toBe('win32')
    expect(runtime.bridge.api.platform).toBe('win32')
    expect(runtime.bridge.notifications).not.toBeNull()
    expect(await runtime.bridge.api.readClipboardText()).toBe('wired text')
    expect(h.calls.some((c) => c.command === 'host_read_clipboard_text')).toBe(true)

    // Early payload click before any UI listener is buffered, then replayed synchronously on subscribe.
    const navHandler = h.listeners.get('host://notification-navigate')
    navHandler?.({ payload: { project_id: 'p1', task_id: 't1', node_id: 'n1' } })
    const clickSpy = vi.fn()
    const stopClick = runtime.bridge.notifications.onNotificationClick(clickSpy)
    expect(typeof stopClick).toBe('function')
    expect(clickSpy).toHaveBeenCalledTimes(1)
    const navSpy = vi.fn()
    runtime.bridge.api.onNotificationNavigate(navSpy)
    expect(navSpy).toHaveBeenCalledTimes(1)
    expect(navSpy).toHaveBeenLastCalledWith({ project_id: 'p1', task_id: 't1', node_id: 'n1' })

    // Live payload click notifies both the controller (focus sync) and the UI channel exactly once.
    navHandler?.({ payload: { project_id: 'p1', task_id: 't1', node_id: 'n2' } })
    expect(clickSpy).toHaveBeenCalledTimes(2)
    expect(clickSpy).toHaveBeenLastCalledWith({
      payload: { project_id: 'p1', task_id: 't1', node_id: 'n2' },
    })
    expect(navSpy).toHaveBeenCalledTimes(2)

    // batchId-only click goes ONLY to the controller click channel (never double-dispatched to UI).
    navHandler?.({ payload: { batchId: 'b-9' } })
    expect(clickSpy).toHaveBeenLastCalledWith({ batchId: 'b-9' })
    expect(navSpy).toHaveBeenCalledTimes(2)
    stopClick()
    navHandler?.({ payload: { batchId: 'b-10' } })
    expect(clickSpy).toHaveBeenCalledTimes(3)

    // uiSettings.update post-hook reaches notification ports; focus aggregation emits focused && visible.
    const settingsSpy = vi.fn()
    runtime.bridge.notifications?.onUiSettingsChanged(settingsSpy)
    await runtime.bridge.api.updateUiSettings({ dock_badge: false })
    expect(settingsSpy).toHaveBeenCalledWith({ ...DEFAULT_UI_SETTINGS, dock_badge: false })

    const focusSpy = vi.fn()
    const stopFocus = runtime.bridge.notifications.onWindowFocusChange(focusSpy)
    runtime.bridge.api.reportWindowFocus(false, true)
    expect(runtime.bridge.notifications.isUnfocused()).toBe(true)
    expect(focusSpy).toHaveBeenCalledWith(false)
    runtime.bridge.api.reportWindowFocus(true, true)
    expect(focusSpy).toHaveBeenLastCalledWith(true)
    stopFocus()
    runtime.bridge.api.reportWindowFocus(false, true)
    expect(focusSpy).toHaveBeenCalledTimes(2)
    // Focus stays renderer-local: non-boolean fields are ignored and no native command is invoked.
    const invokesBeforeFocus = h.calls.length
    runtime.bridge.api.reportWindowFocus(undefined as unknown as boolean, true)
    expect(runtime.bridge.notifications.isUnfocused()).toBe(true)
    expect(h.calls.length).toBe(invokesBeforeFocus)
    expect(h.calls.some((c) => c.command === 'host_report_window_focus')).toBe(false)

    const openSpy = vi.fn()
    runtime.bridge.api.onOpenSettings(openSpy)
    h.listeners.get('host://open-settings')?.({ payload: null })
    expect(openSpy).toHaveBeenCalledTimes(1)

    runtime.dispose()
    expect(kernel.dispose).toHaveBeenCalledTimes(1)
    await flushAll()
  })

  it('subscribes host events before getKernelInfo and buffers Cmd+, during kernel startup', async () => {
    const boot: { resolve?: (info: { url: string; token: string }) => void } = {}
    const h = createHostHarness((command) => {
      if (command === 'host_get_kernel_info') {
        return new Promise((resolve) => {
          boot.resolve = resolve
        })
      }
      return undefined
    })
    const kernel = createFakeKernel()
    const pending = bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: kernel.createKernel as never,
      initialFocus: { focused: true, visible: true },
    })
    await flushAll()

    // Both host listeners are live while the kernel is still starting; Cmd+, lands in the buffer.
    expect(h.listeners.has('host://open-settings')).toBe(true)
    expect(h.listeners.has('host://notification-navigate')).toBe(true)
    h.listeners.get('host://open-settings')?.({ payload: null })
    h.listeners.get('host://notification-navigate')?.({
      payload: { project_id: 'p1', task_id: 't1', node_id: 'n-boot' },
    })
    h.listeners.get('host://notification-navigate')?.({
      payload: { batchId: 'b-ind', project_id: null, task_id: 't-ind', node_id: 'n-ind' },
    })
    h.listeners.get('host://notification-navigate')?.({
      payload: { task_id: 't-bare', node_id: 'n-bare' },
    })

    boot.resolve?.({ url: 'http://127.0.0.1:41001', token: 't'.repeat(64) })
    const runtime = await pending
    const openSpy = vi.fn()
    const navSpy = vi.fn()
    runtime.bridge.api.onOpenSettings(openSpy)
    runtime.bridge.api.onNotificationNavigate(navSpy)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(navSpy).toHaveBeenCalledTimes(3)
    expect(navSpy).toHaveBeenNthCalledWith(1, {
      project_id: 'p1',
      task_id: 't1',
      node_id: 'n-boot',
    })
    expect(navSpy).toHaveBeenNthCalledWith(2, {
      project_id: null,
      task_id: 't-ind',
      node_id: 'n-ind',
    })
    expect(navSpy).toHaveBeenNthCalledWith(3, {
      project_id: null,
      task_id: 't-bare',
      node_id: 'n-bare',
    })
    // Re-subscribing (e.g. toggleSettings identity change) must not replay the buffered event.
    runtime.bridge.api.onOpenSettings(openSpy)
    expect(openSpy).toHaveBeenCalledTimes(1)
    runtime.dispose()
    await flushAll()
  })

  it('unlistens host events when getKernelInfo rejects', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_get_kernel_info') {
        return Promise.reject({ code: 'ready_timeout', message: 'synthetic timeout' })
      }
      return undefined
    })
    await expect(
      bootstrapTauriBridge({
        loadHost: async () => h.host,
        createKernel: createFakeKernel().createKernel as never,
      })
    ).rejects.toEqual({ code: 'ready_timeout', message: 'synthetic timeout' })
    await flushAll()
    expect(h.listeners.size).toBe(0)
  })

  it('resolves { batchId } and combined clicks through api.onNotificationNavigate exactly once', async () => {
    const T0 = 1_800_000_000_000
    let now = T0
    let seq = 0
    const queue = new Map<number, { at: number; fn: () => void }>()
    const timers: NotificationTimers = {
      setTimeout: (fn, ms) => {
        seq += 1
        queue.set(seq, { at: now + Math.max(0, ms), fn })
        return seq
      },
      clearTimeout: (handle) => {
        queue.delete(handle as number)
      },
    }
    const advance = async (ms: number) => {
      now += ms
      for (const [id, item] of [...queue]) {
        if (item.at > now) continue
        queue.delete(id)
        item.fn()
      }
      await flushAll()
    }

    const shown: Array<{ batchId: string; payload?: unknown }> = []
    const h = createHostHarness((command, args) => {
      if (command === 'host_get_kernel_info')
        return { url: 'http://127.0.0.1:41000', token: 't'.repeat(64) }
      if (command === 'host_show_notification') {
        shown.push({ batchId: String(args?.batchId), payload: args?.payload })
      }
      return undefined
    })
    const kernelEvents: { emit?: (event: StudioEvent) => void } = {}
    const snapshot = {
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
        },
      ],
      presets: [],
      interactions: [],
    } as unknown as StudioSnapshot
    const kernelApi = {
      onEvent: vi.fn((cb: (event: StudioEvent) => void) => {
        kernelEvents.emit = cb
        return () => {
          kernelEvents.emit = undefined
        }
      }),
      getSnapshot: vi.fn(async () => snapshot),
      getUiSettings: vi.fn(async () => ({ ...DEFAULT_UI_SETTINGS })),
      listReports: vi.fn(async () => ({ items: [], lastReadAt: null })),
    }
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: (() => ({
        api: kernelApi,
        onReconnect: () => () => undefined,
        dispose: vi.fn(),
      })) as never,
      initialFocus: { focused: false, visible: true },
    })
    const navSpy = vi.fn()
    runtime.bridge.api.onNotificationNavigate(navSpy)

    // Click arriving before the controller subscribes (e.g. right after window recreation) is buffered.
    const navHandler = h.listeners.get('host://notification-navigate')
    navHandler?.({ payload: { batchId: 'early-unknown' } })

    const controller = new RendererDecisionNotificationsController(runtime.bridge, {
      now: () => now,
      timers,
      onNavigate: runtime.dispatchNavigate,
    })
    await controller.start()
    expect(navSpy).not.toHaveBeenCalled()

    kernelEvents.emit?.({
      type: 'interaction',
      interaction: {
        id: 'ix-1',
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
      },
    })
    await advance(3_000)
    expect(shown).toHaveLength(1)
    expect(shown[0]?.payload).toEqual({ project_id: 'p1', task_id: 't1', node_id: 'root' })
    const batchId = shown[0]?.batchId ?? ''

    // Frozen `{ batchId }` contract shape: resolved by the controller and dispatched once to the UI.
    navHandler?.({ payload: { batchId } })
    expect(navSpy).toHaveBeenCalledTimes(1)
    expect(navSpy).toHaveBeenLastCalledWith({ project_id: 'p1', task_id: 't1', node_id: 'root' })

    // Combined `{ batchId, ...payload }` must navigate exactly once (no double jump).
    kernelEvents.emit?.({
      type: 'interaction',
      interaction: {
        id: 'ix-2',
        task_id: 't1',
        node_id: 'root',
        kind: 'permission',
        label: 'Allow again',
        excerpt: 'Allow?',
        detected_at: now,
        updated_at: now,
        notified_parent_at: null,
        escalated_to_user: true,
        escalation_note: null,
      },
    })
    await advance(3_000)
    const secondBatch = shown[1]?.batchId ?? ''
    navHandler?.({
      payload: { batchId: secondBatch, project_id: 'p1', task_id: 't1', node_id: 'root' },
    })
    expect(navSpy).toHaveBeenCalledTimes(2)

    // Independent-task click (`project_id: null` from Rust, or missing): single channel, no double jump
    // even when the batchId is still pending in the controller.
    kernelEvents.emit?.({
      type: 'interaction',
      interaction: {
        id: 'ix-3',
        task_id: 't1',
        node_id: 'root',
        kind: 'permission',
        label: 'Allow third',
        excerpt: 'Allow?',
        detected_at: now,
        updated_at: now,
        notified_parent_at: null,
        escalated_to_user: true,
        escalation_note: null,
      },
    })
    await advance(3_000)
    const thirdBatch = shown[2]?.batchId ?? ''
    navHandler?.({
      payload: { batchId: thirdBatch, project_id: null, task_id: 't-ind', node_id: 'n-ind' },
    })
    expect(navSpy).toHaveBeenCalledTimes(3)
    expect(navSpy).toHaveBeenLastCalledWith({
      project_id: null,
      task_id: 't-ind',
      node_id: 'n-ind',
    })
    navHandler?.({ payload: { batchId: thirdBatch } })
    expect(navSpy).toHaveBeenCalledTimes(3)

    controller.dispose()
    runtime.dispose()
    await flushAll()
  })
})

describe('production refresh guard, settings shortcut, window controls, CSP & drag region', () => {
  const key = (
    k: string,
    mods: Partial<{ meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }> = {}
  ) => ({
    key: k,
    metaKey: Boolean(mods.meta),
    ctrlKey: Boolean(mods.ctrl),
    shiftKey: Boolean(mods.shift),
    altKey: Boolean(mods.alt),
  })

  it('blocks Cmd+R / Cmd+Shift+R / Ctrl+Shift+R in production while preserving Ctrl+R and dev mode', () => {
    const prod = { isDev: false }
    expect(shouldBlockRefreshShortcut(key('r', { meta: true }), prod)).toBe(true)
    expect(shouldBlockRefreshShortcut(key('R', { meta: true, shift: true }), prod)).toBe(true)
    expect(shouldBlockRefreshShortcut(key('r', { ctrl: true, shift: true }), prod)).toBe(true)
    expect(shouldBlockRefreshShortcut(key('r', { ctrl: true }), prod)).toBe(false)
    expect(shouldBlockRefreshShortcut(key('r'), prod)).toBe(false)
    expect(shouldBlockRefreshShortcut(key('r', { meta: true, alt: true }), prod)).toBe(false)
    expect(shouldBlockRefreshShortcut(key('r', { meta: true }), { isDev: true })).toBe(false)
  })

  it('captures Cmd/Ctrl+, per platform: macOS defers only Cmd+, to the native menu', () => {
    const cmd = key(',', { meta: true })
    const ctrl = key(',', { ctrl: true })
    const cmdCtrl = key(',', { meta: true, ctrl: true })
    const cases: Array<{
      platform: string
      deferCmd: boolean
      captureCmd: boolean
      captureCtrl: boolean
    }> = [
      { platform: 'darwin', deferCmd: true, captureCmd: false, captureCtrl: true },
      { platform: 'win32', deferCmd: false, captureCmd: true, captureCtrl: true },
      { platform: 'linux', deferCmd: false, captureCmd: true, captureCtrl: true },
    ]
    for (const c of cases) {
      const defer = shouldDeferSettingsShortcutToNativeMenu(c.platform)
      expect(defer, `${c.platform} defer`).toBe(c.deferCmd)
      expect(shouldCaptureSettingsShortcut(cmd, defer), `${c.platform} Cmd+,`).toBe(c.captureCmd)
      expect(shouldCaptureSettingsShortcut(ctrl, defer), `${c.platform} Ctrl+,`).toBe(c.captureCtrl)
      expect(shouldCaptureSettingsShortcut(cmdCtrl, defer), `${c.platform} Cmd+Ctrl+,`).toBe(
        c.captureCmd
      )
      expect(
        shouldCaptureSettingsShortcut({ code: 'Comma', ...ctrl }, defer),
        `${c.platform} code`
      ).toBe(true)
      for (const blocked of [
        key(','),
        key(',', { meta: true, shift: true }),
        key(',', { ctrl: true, shift: true }),
        key(',', { meta: true, alt: true }),
        key(',', { ctrl: true, alt: true }),
      ]) {
        expect(shouldCaptureSettingsShortcut(blocked, defer), `${c.platform} modifiers`).toBe(false)
      }
    }
  })

  it('renders caption buttons only on Windows', () => {
    expect(shouldRenderTauriWindowControls('win32')).toBe(true)
    expect(shouldRenderTauriWindowControls('darwin')).toBe(false)
    expect(shouldRenderTauriWindowControls('linux')).toBe(false)
    expect(shouldRenderTauriWindowControls(undefined)).toBe(false)
  })

  it('wires useSettingsView capture through the platform policy instead of skipping capture', () => {
    const hook = readRepo('src/renderer/src/hooks/useSettingsView.ts')
    expect(hook).toContain('shouldDeferSettingsShortcutToNativeMenu(')
    expect(hook).toContain('shouldCaptureSettingsShortcut(event, deferCmdToNativeMenu)')
    expect(hook).toContain("window.addEventListener('keydown', onKeyDownCapture, true)")
  })

  it('sets CSP connect-src, deep drag region, and unconditional Tauri bootstrap without document.title', () => {
    const html = readRepo('src/renderer/index.html')
    expect(html).toContain('ws://127.0.0.1:* http://127.0.0.1:*')
    expect(html).toContain(
      "connect-src 'self' ws://localhost:* http://localhost:* ws://127.0.0.1:* http://127.0.0.1:* ipc: http://ipc.localhost;"
    )
    const header = readRepo('src/renderer/src/components/AppHeader.tsx')
    expect(header).toContain('data-tauri-drag-region="deep"')
    expect(header).toContain('<TauriWindowControls />')
    const main = readRepo('src/renderer/src/main.tsx')
    expect(main).toContain('parseKernelBootError')
    expect(main).toContain("import { App } from './App.tsx'")
    expect(main).not.toContain("import('./App.tsx')")
    expect(main).toContain('installProductionRefreshGuard(window')
    expect(main).toContain('void bootstrapTauriBridge().then(')
    expect(main).not.toMatch(/isTauriRuntime|document\.title|BUILD_IDENTITY/)
  })
})
