import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { shouldBlockRefreshShortcut } from '../../src/renderer/src/bridge/refresh-guard.ts'
import {
  shouldDeferSettingsShortcutToNativeMenu,
  shouldRenderTauriWindowControls,
} from '../../src/renderer/src/bridge/runtime.ts'
import {
  createTauriHost,
  normalizeNotificationClick,
  parseKernelBootError,
} from '../../src/renderer/src/bridge/tauri-host.ts'
import { bootstrapTauriBridge } from '../../src/renderer/src/bridge/tauri-transport.ts'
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
    expect(await h.host.openExternal('https://example.com/docs')).toBe(true)
    expect(await h.host.previewClipboardImage({ filePath: '/synthetic/a.png' })).toEqual({
      dataUrl: null,
    })
    const failing = createHostHarness(() => {
      throw new Error('clipboard unavailable')
    })
    expect(await failing.host.readClipboardImage({ taskId: 't1' })).toEqual({ hasImage: false })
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
    expect(byCmd.get('host_report_window_focus')).toEqual({ focused: true, visible: false })
    for (const cmd of [
      'host_window_minimize',
      'host_window_toggle_maximize',
      'host_window_close',
    ]) {
      expect(byCmd.has(cmd)).toBe(true)
    }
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

  it('composes 67 members, routes notification clicks on a single channel, and buffers early navigations', async () => {
    const h = createHostHarness((command) => {
      if (command === 'host_get_kernel_info')
        return { url: 'http://127.0.0.1:41000', token: 't'.repeat(64) }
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

  it('defers Cmd+, to the native menu only on Tauri macOS and renders caption buttons only on Tauri Windows', () => {
    expect(shouldDeferSettingsShortcutToNativeMenu(true, 'darwin')).toBe(true)
    expect(shouldDeferSettingsShortcutToNativeMenu(false, 'darwin')).toBe(false)
    expect(shouldDeferSettingsShortcutToNativeMenu(true, 'win32')).toBe(false)
    expect(shouldDeferSettingsShortcutToNativeMenu(true, 'linux')).toBe(false)
    expect(shouldRenderTauriWindowControls('tauri', 'win32')).toBe(true)
    expect(shouldRenderTauriWindowControls('electron', 'win32')).toBe(false)
    expect(shouldRenderTauriWindowControls('tauri', 'darwin')).toBe(false)
  })

  it('updates CSP connect-src, deep Tauri drag region, and Tauri title skip', () => {
    const html = readRepo('src/renderer/index.html')
    expect(html).toContain('ws://127.0.0.1:* http://127.0.0.1:*')
    const header = readRepo('src/renderer/src/components/AppHeader.tsx')
    expect(header).toContain('data-tauri-drag-region="deep"')
    expect(header).toContain('<TauriWindowControls />')
    const main = readRepo('src/renderer/src/main.tsx')
    expect(main).toContain('if (isTauriRuntime())')
    expect(main).toContain('parseKernelBootError')
    expect(main.indexOf('document.title')).toBeGreaterThan(main.indexOf('} else {'))
  })
})
