import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RotateCw } from 'lucide-react'
import { type ComponentType, createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createBootRetryController } from '../../src/renderer/src/bridge/boot-retry.ts'
import {
  createTauriHost,
  type KernelBootError,
  type KernelInfo,
  kernelBootRetryLabel,
} from '../../src/renderer/src/bridge/tauri-host.ts'
import { retryTauriBridge } from '../../src/renderer/src/bridge/tauri-transport.ts'

interface RetryButtonProps {
  variant: 'secondary'
  size: 'sm'
  loading: boolean
  children?: ReactNode
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const LOCKED = {
  code: 'kernel_locked',
  message: 'Another Agent Studio instance is starting',
} as const
const FRESH_INFO: KernelInfo = { url: 'http://127.0.0.1:45123', token: 'f'.repeat(64) }

const deferred = <T>() => {
  let resolvePromise: (value: T) => void = () => undefined
  let rejectPromise: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res
    rejectPromise = rej
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

const createFakeHost = (retryKernelBoot: () => Promise<KernelInfo>) => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>()
  const invoke = vi.fn(async (command: string) => {
    if (command === 'host_retry_kernel_boot') return retryKernelBoot()
    if (command === 'host_get_kernel_info') return FRESH_INFO
    if (command === 'host_get_app_info') return { platform: 'darwin' }
    return undefined
  })
  const listen = vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
  const host = createTauriHost(
    invoke as unknown as Parameters<typeof createTauriHost>[0],
    listen as unknown as Parameters<typeof createTauriHost>[1]
  )
  const kernel = {
    api: {},
    setEndpoint: vi.fn(),
    onReconnect: vi.fn(() => () => undefined),
    dispose: vi.fn(),
  }
  return { host, invoke, listen, listeners, kernel }
}

describe('retryKernelBoot host command and localized label', () => {
  it('invokes host_retry_kernel_boot with no args and returns fresh KernelInfo', async () => {
    const h = createFakeHost(async () => FRESH_INFO)
    await expect(h.host.retryKernelBoot()).resolves.toEqual(FRESH_INFO)
    expect(h.invoke).toHaveBeenCalledWith('host_retry_kernel_boot')
  })

  it('propagates the shell { code, message } rejection from host_retry_kernel_boot', async () => {
    const h = createFakeHost(async () => {
      throw LOCKED
    })
    await expect(h.host.retryKernelBoot()).rejects.toEqual(LOCKED)
  })

  it('localizes the Retry label for zh (default) and en locales', () => {
    expect(kernelBootRetryLabel('zh-CN')).toBe('重试')
    expect(kernelBootRetryLabel('zh')).toBe('重试')
    expect(kernelBootRetryLabel('en')).toBe('Retry')
    expect(kernelBootRetryLabel('en-US')).toBe('Retry')
    expect(kernelBootRetryLabel('')).toBe('重试')
    vi.stubGlobal('navigator', { language: 'zh-CN' })
    expect(kernelBootRetryLabel()).toBe('重试')
    vi.stubGlobal('navigator', { language: 'en-US' })
    expect(kernelBootRetryLabel()).toBe('Retry')
    vi.stubGlobal('navigator', undefined)
    expect(kernelBootRetryLabel()).toBe('重试')
    vi.unstubAllGlobals()
  })
})

describe('createBootRetryController', () => {
  it('runs a retry to recovery, stays loading through handoff, and ignores re-entrant clicks', async () => {
    const gate = deferred<string>()
    const recover = vi.fn(() => gate.promise)
    const onRecovered = vi.fn()
    const controller = createBootRetryController({ initialError: LOCKED, recover, onRecovered })
    const listener = vi.fn()
    controller.subscribe(listener)

    const initial = controller.getSnapshot()
    expect(initial).toEqual({ error: LOCKED, isRetrying: false })
    expect(controller.getSnapshot()).toBe(initial)

    const first = controller.retry()
    expect(controller.getSnapshot()).toEqual({ error: LOCKED, isRetrying: true })
    expect(listener).toHaveBeenCalledTimes(1)
    await controller.retry()
    expect(recover).toHaveBeenCalledTimes(1)

    gate.resolve('runtime-2')
    await first
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith('runtime-2')
    expect(controller.getSnapshot().isRetrying).toBe(true)
  })

  it('surfaces the new error when a retry fails again and allows another retry to succeed', async () => {
    const stillLocked: KernelBootError = { code: 'kernel_locked', message: 'still locked' }
    const nodeMissing: KernelBootError = { code: 'node_not_found', message: 'Node.js 24 not found' }
    const recover = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(nodeMissing)
      .mockResolvedValueOnce('runtime-3')
    const onRecovered = vi.fn()
    const controller = createBootRetryController({
      initialError: stillLocked,
      recover,
      onRecovered,
    })

    await controller.retry()
    expect(controller.getSnapshot()).toEqual({ error: nodeMissing, isRetrying: false })
    expect(onRecovered).not.toHaveBeenCalled()

    await controller.retry()
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith('runtime-3')
    expect(recover).toHaveBeenCalledTimes(2)
  })

  it('maps non-shell rejections to spawn_failed and stops after dispose', async () => {
    const gate = deferred<string>()
    const onRecovered = vi.fn()
    const controller = createBootRetryController({
      initialError: LOCKED,
      recover: () => gate.promise,
      onRecovered,
    })
    const listener = vi.fn()
    const unsub = controller.subscribe(listener)
    const pending = controller.retry()
    unsub()
    controller.dispose()
    gate.resolve('late')
    await pending
    expect(onRecovered).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledTimes(1)

    const failing = createBootRetryController({
      initialError: LOCKED,
      recover: () => Promise.reject(new Error('IPC bridge closed')),
      onRecovered,
    })
    await failing.retry()
    expect(failing.getSnapshot()).toEqual({
      error: { code: 'spawn_failed', message: 'IPC bridge closed' },
      isRetrying: false,
    })
  })
})

describe('retryTauriBridge', () => {
  it('re-runs shell boot before bootstrapping a fresh runtime against the new endpoint', async () => {
    const order: string[] = []
    const h = createFakeHost(async () => {
      order.push('retry')
      return FRESH_INFO
    })
    const createKernel = vi.fn((opts: { url: string; token: string }) => {
      order.push(`kernel:${opts.url}`)
      return h.kernel
    })
    const loadHost = vi.fn(async () => h.host)

    const runtime = await retryTauriBridge({ loadHost, createKernel: createKernel as never })
    expect(order).toEqual(['retry', `kernel:${FRESH_INFO.url}`])
    expect(loadHost).toHaveBeenCalledTimes(1)
    expect(h.listeners.size).toBe(4)
    runtime.dispose()
  })

  it('rejects without subscribing host events or creating a kernel when shell retry fails', async () => {
    const h = createFakeHost(async () => {
      throw LOCKED
    })
    const createKernel = vi.fn(() => h.kernel)
    await expect(
      retryTauriBridge({ loadHost: async () => h.host, createKernel: createKernel as never })
    ).rejects.toEqual(LOCKED)
    expect(h.listen).not.toHaveBeenCalled()
    expect(createKernel).not.toHaveBeenCalled()
  })
})

describe('BootErrorView retry affordance and main.tsx wiring', () => {
  it('renders the @/ui Button in idle and in-flight states using semantic tokens only', async () => {
    const { Button } = await vi.importActual<{ Button: ComponentType<RetryButtonProps> }>(
      '../../src/ui/Button.tsx'
    )
    const idle = renderToStaticMarkup(
      createElement(Button, { variant: 'secondary', size: 'sm', loading: false }, [
        createElement(RotateCw, { key: 'icon' }),
        kernelBootRetryLabel('zh-CN'),
      ])
    )
    expect(idle).toContain('重试')
    expect(idle).not.toContain('disabled=""')
    expect(idle).not.toContain('aria-busy')

    const busy = renderToStaticMarkup(
      createElement(Button, { variant: 'secondary', size: 'sm', loading: true }, [
        createElement(RotateCw, { key: 'icon' }),
        kernelBootRetryLabel('zh-CN'),
      ])
    )
    expect(busy).toContain('disabled=""')
    expect(busy).toContain('aria-busy="true"')
    expect(busy).toContain('animate-spin')
    expect(busy).not.toMatch(/#[0-9a-fA-F]{3,8}/)
  })

  it('wires Retry into both boot-error entry points and remounts App on recovery', () => {
    const main = readFileSync(join(REPO_ROOT, 'src/renderer/src/main.tsx'), 'utf8')
    expect(main).toContain(
      "import { Button, ToastProvider, TooltipProvider, useToast } from '@/ui'"
    )
    expect(main).toContain('loading={isRetrying}')
    expect(main).toContain('kernelBootRetryLabel()')
    expect(main).toContain('useSyncExternalStore(controller.subscribe, controller.getSnapshot)')
    expect(main).toContain('const next = await retryTauriBridge()')
    expect(main).toContain('activeRuntime?.dispose()')
    expect(main).toContain('<App key={generation} />')
    expect(main).toContain('<KernelErrorOverlay error={kernelError} onRecovered={onRecovered} />')
    expect(main).toContain('initialError: parseKernelBootError(err)')
    // `ui_load_failed` is a renderer crash, not a kernel boot failure: it must not offer boot retry.
    const uiLoadFailed = main.match(/<BootErrorView\s+title="界面加载失败"[\s\S]*?\/>/)?.[0]
    expect(uiLoadFailed).toContain('code="ui_load_failed"')
    expect(uiLoadFailed).not.toContain('onRetry')
    expect(main).not.toMatch(/#[0-9a-fA-F]{6}\b/)
  })
})
