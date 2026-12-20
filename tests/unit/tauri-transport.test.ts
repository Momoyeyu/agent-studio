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

  it('uses frozen camelCase command keys, tri-state flash, and safe fallbacks', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_pick_directory') return { canceled: false, path: null }
      if (command === 'host_open_external') return true
      if (command === 'host_get_notification_permission') return 'denied'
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
    h.host.reportWindowFocus(true, false)
    h.host.windowMinimize()
    h.host.windowToggleMaximize()
    h.host.windowClose()
    expect(await h.host.getNotificationPermission()).toBe('denied')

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
    expect(byCmd.get('host_report_window_focus')).toEqual({ focused: true, visible: false })
    for (const cmd of [
      'host_window_minimize',
      'host_window_toggle_maximize',
      'host_window_close',
    ]) {
      expect(byCmd.has(cmd)).toBe(true)
    }
  })

  it('normalizes canceled pickDirectory results, trimmed external URLs, and non-boolean focus flags', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_pick_directory') return { canceled: true, path: '/should-drop' }
      if (command === 'host_open_external') return true
      return undefined
    })
    expect(await h.host.pickDirectory()).toEqual({ canceled: true })
    await h.host.openExternal(' https://example.com/a b ')
    h.host.reportWindowFocus(undefined as unknown as boolean, true)
    const byCmd = new Map(h.calls.map((c) => [c.command, c.args]))
    expect(byCmd.get('host_open_external')).toEqual({ url: 'https://example.com/a%20b' })
    expect(byCmd.get('host_report_window_focus')).toEqual({ focused: null, visible: true })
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

  it('composes the 67-member bridge + optional host capabilities, routes notification clicks on a single channel, and buffers early navigations', async () => {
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
    expect(runtime.bridge.kind).toBe('tauri')
    expect(runtime.bridge.platform).toBe('win32')
    expect(runtime.bridge.api.platform).toBe('win32')
    expect(runtime.bridge.notifications).not.toBeNull()
    expect(await runtime.bridge.api.readClipboardText?.()).toBe('wired text')
    expect(h.calls.some((c) => c.command === 'host_read_clipboard_text')).toBe(true)

    // Early payload click before any UI listener is buffered, then delivered once to api.onNotificationNavigate.
    const navHandler = h.listeners.get('host://notification-navigate')
    navHandler?.({ payload: { project_id: 'p1', task_id: 't1', node_id: 'n1' } })
    const clickSpy = vi.fn()
    const stopClick = await runtime.transport.listenNotificationClick(clickSpy)
    const navSpy = vi.fn()
    runtime.bridge.api.onNotificationNavigate(navSpy)
    expect(navSpy).toHaveBeenCalledTimes(1)
    expect(navSpy).toHaveBeenLastCalledWith({ project_id: 'p1', task_id: 't1', node_id: 'n1' })

    // Live payload click notifies both the controller (focus sync) and the UI channel exactly once.
    navHandler?.({ payload: { project_id: 'p1', task_id: 't1', node_id: 'n2' } })
    expect(clickSpy).toHaveBeenLastCalledWith({
      payload: { project_id: 'p1', task_id: 't1', node_id: 'n2' },
    })
    expect(navSpy).toHaveBeenCalledTimes(2)

    // batchId-only click goes ONLY to the controller click channel (never double-dispatched to UI).
    navHandler?.({ payload: { batchId: 'b-9' } })
    expect(clickSpy).toHaveBeenLastCalledWith({ batchId: 'b-9' })
    expect(navSpy).toHaveBeenCalledTimes(2)
    stopClick()

    // uiSettings.update post-hook reaches notification ports; focus aggregation emits focused && visible.
    const settingsSpy = vi.fn()
    runtime.bridge.notifications?.onUiSettingsChanged(settingsSpy)
    await runtime.bridge.api.updateUiSettings({ dock_badge: false })
    expect(settingsSpy).toHaveBeenCalledWith({ ...DEFAULT_UI_SETTINGS, dock_badge: false })

    const focusSpy = vi.fn()
    const stopFocus = await runtime.transport.listenWindowFocus(focusSpy)
    runtime.bridge.api.reportWindowFocus(false, true)
    expect(runtime.transport.isUnfocused()).toBe(true)
    expect(focusSpy).toHaveBeenCalledWith(false)
    runtime.bridge.api.reportWindowFocus(true, true)
    expect(focusSpy).toHaveBeenLastCalledWith(true)
    stopFocus()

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

    boot.resolve?.({ url: 'http://127.0.0.1:41001', token: 't'.repeat(64) })
    const runtime = await pending
    const openSpy = vi.fn()
    const navSpy = vi.fn()
    runtime.bridge.api.onOpenSettings(openSpy)
    runtime.bridge.api.onNotificationNavigate(navSpy)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(navSpy).toHaveBeenCalledWith({ project_id: 'p1', task_id: 't1', node_id: 'n-boot' })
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

  it('captures Cmd/Ctrl+, per shell/platform matrix: Tauri macOS defers only Cmd+, to the native menu', () => {
    const cmd = key(',', { meta: true })
    const ctrl = key(',', { ctrl: true })
    const cmdCtrl = key(',', { meta: true, ctrl: true })
    const cases: Array<{
      label: string
      tauri: boolean
      platform: string
      deferCmd: boolean
      captureCmd: boolean
      captureCtrl: boolean
    }> = [
      {
        label: 'tauri macOS',
        tauri: true,
        platform: 'darwin',
        deferCmd: true,
        captureCmd: false,
        captureCtrl: true,
      },
      {
        label: 'electron macOS',
        tauri: false,
        platform: 'darwin',
        deferCmd: false,
        captureCmd: true,
        captureCtrl: true,
      },
      {
        label: 'tauri windows',
        tauri: true,
        platform: 'win32',
        deferCmd: false,
        captureCmd: true,
        captureCtrl: true,
      },
      {
        label: 'electron windows',
        tauri: false,
        platform: 'win32',
        deferCmd: false,
        captureCmd: true,
        captureCtrl: true,
      },
      {
        label: 'tauri linux',
        tauri: true,
        platform: 'linux',
        deferCmd: false,
        captureCmd: true,
        captureCtrl: true,
      },
      {
        label: 'electron linux',
        tauri: false,
        platform: 'linux',
        deferCmd: false,
        captureCmd: true,
        captureCtrl: true,
      },
    ]
    for (const c of cases) {
      const defer = shouldDeferSettingsShortcutToNativeMenu(c.tauri, c.platform)
      expect(defer, `${c.label} defer`).toBe(c.deferCmd)
      expect(shouldCaptureSettingsShortcut(cmd, defer), `${c.label} Cmd+,`).toBe(c.captureCmd)
      expect(shouldCaptureSettingsShortcut(ctrl, defer), `${c.label} Ctrl+,`).toBe(c.captureCtrl)
      expect(shouldCaptureSettingsShortcut(cmdCtrl, defer), `${c.label} Cmd+Ctrl+,`).toBe(
        c.captureCmd
      )
      expect(
        shouldCaptureSettingsShortcut({ code: 'Comma', ...ctrl }, defer),
        `${c.label} code`
      ).toBe(true)
      for (const blocked of [
        key(','),
        key(',', { meta: true, shift: true }),
        key(',', { ctrl: true, shift: true }),
        key(',', { meta: true, alt: true }),
        key(',', { ctrl: true, alt: true }),
      ]) {
        expect(shouldCaptureSettingsShortcut(blocked, defer), `${c.label} modifiers`).toBe(false)
      }
    }
  })

  it('renders caption buttons only on Tauri Windows', () => {
    expect(shouldRenderTauriWindowControls('tauri', 'win32')).toBe(true)
    expect(shouldRenderTauriWindowControls('electron', 'win32')).toBe(false)
    expect(shouldRenderTauriWindowControls('tauri', 'darwin')).toBe(false)
  })

  it('wires useSettingsView capture through the shell/platform policy instead of skipping capture', () => {
    const hook = readRepo('src/renderer/src/hooks/useSettingsView.ts')
    expect(hook).toContain('shouldDeferSettingsShortcutToNativeMenu(')
    expect(hook).toContain('shouldCaptureSettingsShortcut(event, deferCmdToNativeMenu)')
    expect(hook).toContain("window.addEventListener('keydown', onKeyDownCapture, true)")
  })

  it('updates CSP connect-src, deep Tauri drag region, and Tauri title skip', () => {
    const html = readRepo('src/renderer/index.html')
    expect(html).toContain('ws://127.0.0.1:* http://127.0.0.1:*')
    expect(html).toContain(
      "connect-src 'self' ws://localhost:* http://localhost:* ws://127.0.0.1:* http://127.0.0.1:* ipc: http://ipc.localhost;"
    )
    const header = readRepo('src/renderer/src/components/AppHeader.tsx')
    expect(header).toContain('data-tauri-drag-region="deep"')
    expect(header).toContain('<TauriWindowControls />')
    const main = readRepo('src/renderer/src/main.tsx')
    expect(main).toContain('if (isTauriRuntime())')
    expect(main).toContain('parseKernelBootError')
    expect(main.indexOf('document.title')).toBeGreaterThan(main.indexOf('} else {'))
    // Keep App statically imported so packaged Electron renders before did-finish-load (no blank frame),
    // and gate the renderer refresh guard to Tauri because Electron Main owns app.isPackaged reload policy.
    expect(main).toContain("import { App } from './App.tsx'")
    expect(main).not.toContain("import('./App.tsx')")
    expect(main.indexOf('installProductionRefreshGuard(window')).toBeGreaterThan(
      main.indexOf('if (isTauriRuntime())')
    )
    expect(main.indexOf('installProductionRefreshGuard(window')).toBeLessThan(
      main.indexOf('} else {')
    )
  })
})
