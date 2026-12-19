import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  createKernelTransport,
  KERNEL_WS_RECONNECT_MS,
  type WebSocketLike,
} from '../../src/renderer/src/bridge/kernel-transport.ts'
import {
  createTauriHost,
  formatRestoredBackupToast,
  kernelBootErrorTitle,
  normalizeRestoredFromBackup,
  parseKernelBootError,
} from '../../src/renderer/src/bridge/tauri-host.ts'
import { bootstrapTauriBridge } from '../../src/renderer/src/bridge/tauri-transport.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const flushAll = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

const createHarness = (kernelInfo: unknown) => {
  const listeners = new Map<string, (event: { payload: unknown }) => void>()
  const invoke = vi.fn(async (command: string) => {
    if (command === 'host_get_kernel_info') {
      if (kernelInfo instanceof Error) throw kernelInfo
      if (typeof kernelInfo === 'function') return (kernelInfo as () => unknown)()
      return kernelInfo
    }
    return undefined
  })
  const listen = vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
  const reconnects = new Set<() => void>()
  const kernel = {
    api: {},
    setEndpoint: vi.fn(),
    onReconnect: vi.fn((cb: () => void) => {
      reconnects.add(cb)
      return () => reconnects.delete(cb)
    }),
    dispose: vi.fn(),
  }
  return {
    host: createTauriHost(
      invoke as unknown as Parameters<typeof createTauriHost>[0],
      listen as unknown as Parameters<typeof createTauriHost>[1]
    ),
    invoke,
    listeners,
    kernel,
  }
}

class FakeWebSocket implements WebSocketLike {
  readyState = 0
  sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
}

const createRealKernelFactory = () => {
  const sockets: FakeWebSocket[] = []
  const rpcs: Array<{ url: string; auth: string }> = []
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let timerSeq = 0
  const createKernel = (opts: { url: string; token: string }) =>
    createKernelTransport({
      url: opts.url,
      token: opts.token,
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>
        rpcs.push({ url: String(input), auth: headers.authorization ?? '' })
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { projects: [], tasks: [], nodes: [] } }),
        } as Response
      }) as unknown as typeof fetch,
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url)
        sockets.push(ws)
        return ws
      },
      setTimeoutFn: (fn, ms) => {
        timerSeq += 1
        timers.set(timerSeq, { fn, ms })
        return timerSeq
      },
      clearTimeoutFn: (handle) => {
        timers.delete(handle as number)
      },
    })
  return { createKernel, sockets, rpcs, timers }
}

const KERNEL_INFO = { url: 'http://127.0.0.1:42000', token: 't'.repeat(64) }

describe('guardian boot error codes and titles', () => {
  it('parses backup_failed, db_corrupt, kernel_crash_loop and still falls back to spawn_failed', () => {
    for (const code of ['backup_failed', 'db_corrupt', 'kernel_crash_loop'] as const) {
      expect(parseKernelBootError({ code, message: `m-${code}` })).toEqual({
        code,
        message: `m-${code}`,
      })
      expect(parseKernelBootError({ code, message: '' })).toEqual({ code, message: code })
    }
    expect(parseKernelBootError({ code: 'future_code', message: 'x' })).toEqual({
      code: 'spawn_failed',
      message: 'x',
    })
  })

  it('maps BootErrorView titles per code with a generic fallback', () => {
    expect(kernelBootErrorTitle('backup_failed')).toBe('备份失败，已停止启动')
    expect(kernelBootErrorTitle('db_corrupt')).toBe('数据库损坏且无可用备份')
    expect(kernelBootErrorTitle('kernel_crash_loop')).toBe('内核反复崩溃，已停止自动重启')
    expect(kernelBootErrorTitle('spawn_failed')).toBe('本地内核启动失败')
    expect(kernelBootErrorTitle('node_not_found')).toBe('本地内核启动失败')
    expect(kernelBootErrorTitle('unknown')).toBe('本地内核启动失败')
  })
})

describe('restored_from_backup normalization and toast copy', () => {
  it('accepts only a non-empty backup_file and positive finite created_at', () => {
    const valid = {
      backup_file: 'studio-20261220T010203Z-0.7.12-to-0.8.0.db',
      created_at: 1_766_000_000_000,
    }
    expect(normalizeRestoredFromBackup(valid)).toEqual(valid)
    for (const bad of [
      undefined,
      null,
      'studio.db',
      {},
      { backup_file: '', created_at: 1 },
      { backup_file: '   ', created_at: 1 },
      { backup_file: 'a.db', created_at: Number.NaN },
      { backup_file: 'a.db', created_at: -5 },
      { backup_file: 'a.db', created_at: '1766000000000' },
    ]) {
      expect(normalizeRestoredFromBackup(bad)).toBeNull()
    }
  })

  it('formats the one-time toast with backup file name and formatted time', () => {
    const text = formatRestoredBackupToast(
      { backup_file: 'studio-backup.db', created_at: 1_766_000_000_000 },
      (ms) => `T=${ms}`
    )
    expect(text).toContain('studio-backup.db')
    expect(text).toContain('T=1766000000000')
    const defaultText = formatRestoredBackupToast({
      backup_file: 'studio-backup.db',
      created_at: 1_766_000_000_000,
    })
    expect(defaultText).toMatch(/（备份时间 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}）$/)
  })

  it('replays boot-time restored_from_backup once to the first subscriber and stays silent when absent', async () => {
    const restored = { backup_file: 'studio-1.db', created_at: 1_766_000_000_000 }
    const h = createHarness({ ...KERNEL_INFO, restored_from_backup: restored })
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: (() => h.kernel) as never,
    })
    const first = vi.fn()
    const second = vi.fn()
    runtime.subscribeRestoredFromBackup(first)
    runtime.subscribeRestoredFromBackup(second)
    expect(first).toHaveBeenCalledTimes(1)
    expect(first).toHaveBeenCalledWith(restored)
    expect(second).not.toHaveBeenCalled()
    runtime.dispose()

    const plain = createHarness(KERNEL_INFO)
    const plainRuntime = await bootstrapTauriBridge({
      loadHost: async () => plain.host,
      createKernel: (() => plain.kernel) as never,
    })
    const none = vi.fn()
    plainRuntime.subscribeRestoredFromBackup(none)
    expect(none).not.toHaveBeenCalled()
    plainRuntime.dispose()
  })
})

describe('host://kernel-error and host://kernel-restarted wiring', () => {
  it('buffers host://kernel-error before mount, parses payload, stops the kernel, and unlistens on dispose', async () => {
    const h = createHarness(KERNEL_INFO)
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: (() => h.kernel) as never,
    })
    const emitError = h.listeners.get('host://kernel-error')
    expect(emitError).toBeDefined()

    // Crash loop trips before React mounts: buffered and replayed to the first subscriber.
    emitError?.({ payload: { code: 'kernel_crash_loop', message: '60s 内崩溃 3 次' } })
    const seen: Array<{ code: string; message: string }> = []
    const unsub = runtime.subscribeKernelError((err) => seen.push(err))
    expect(seen).toEqual([{ code: 'kernel_crash_loop', message: '60s 内崩溃 3 次' }])
    expect(h.kernel.dispose).toHaveBeenCalledTimes(1)

    emitError?.({ payload: { code: 'mystery', message: 'x' } })
    expect(seen).toHaveLength(1)
    unsub()

    runtime.dispose()
    await flushAll()
    expect(h.listeners.size).toBe(0)
  })

  it('refreshes the endpoint from host_get_kernel_info on host://kernel-restarted before reconnecting and rehydrating', async () => {
    const oldInfo = KERNEL_INFO
    const restarted = {
      url: 'http://127.0.0.1:43999',
      token: 'b'.repeat(64),
      restored_from_backup: { backup_file: 'studio-restart.db', created_at: 1_766_000_123_000 },
    }
    let infoCalls = 0
    const h = createHarness(() => {
      infoCalls += 1
      return infoCalls === 1 ? oldInfo : restarted
    })
    const net = createRealKernelFactory()
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: net.createKernel as never,
    })
    const rehydrate = vi.fn(() => {
      void runtime.bridge.api.getSnapshot()
    })
    const restoredToasts: unknown[] = []
    runtime.onReconnect(rehydrate)
    runtime.subscribeRestoredFromBackup((info) => restoredToasts.push(info))
    await runtime.bridge.api.setActiveTerminal('n-42')

    const firstSocket = net.sockets[0]
    expect(firstSocket?.url).toContain('127.0.0.1:42000')
    firstSocket?.open()
    expect(rehydrate).not.toHaveBeenCalled()

    // Old kernel died; reconnect timer is pending against the dead port.
    firstSocket?.close()
    expect(net.timers.size).toBe(1)
    expect([...net.timers.values()][0]?.ms).toBe(KERNEL_WS_RECONNECT_MS)

    h.listeners.get('host://kernel-restarted')?.({ payload: null })
    await flushAll()
    expect(infoCalls).toBe(2)
    expect(net.timers.size).toBe(0)
    expect(restoredToasts).toEqual([restarted.restored_from_backup])

    const secondSocket = net.sockets[1]
    expect(secondSocket?.url).toBe(`ws://127.0.0.1:43999/ws?token=${'b'.repeat(64)}&subscribe=n-42`)
    secondSocket?.open()
    expect(JSON.parse(secondSocket?.sent[0] ?? '{}')).toEqual({
      type: 'subscribe_terminal',
      node_id: 'n-42',
    })
    expect(rehydrate).toHaveBeenCalledTimes(1)
    await flushAll()
    expect(net.rpcs.at(-1)).toEqual({
      url: 'http://127.0.0.1:43999/rpc/snapshot',
      auth: `Bearer ${'b'.repeat(64)}`,
    })
    runtime.dispose()
  })

  it('stops reconnecting and surfaces the error when crash loop hits during restart refresh', async () => {
    let infoCalls = 0
    const h = createHarness(() => {
      infoCalls += 1
      if (infoCalls === 1) return KERNEL_INFO
      return Promise.reject({ code: 'kernel_crash_loop', message: '60s 内异常退出 3 次' })
    })
    const net = createRealKernelFactory()
    const runtime = await bootstrapTauriBridge({
      loadHost: async () => h.host,
      createKernel: net.createKernel as never,
    })
    const errors: Array<{ code: string; message: string }> = []
    runtime.subscribeKernelError((err) => errors.push(err))
    net.sockets[0]?.open()
    net.sockets[0]?.close()
    expect(net.timers.size).toBe(1)

    h.listeners.get('host://kernel-restarted')?.({ payload: null })
    await flushAll()
    expect(errors).toEqual([{ code: 'kernel_crash_loop', message: '60s 内异常退出 3 次' }])
    expect(net.timers.size).toBe(0)
    expect(net.sockets).toHaveLength(1)
    runtime.dispose()
  })

  it('unlistens all four host events when kernel boot fails', async () => {
    const h = createHarness(() => Promise.reject({ code: 'db_corrupt', message: 'no backup' }))
    await expect(
      bootstrapTauriBridge({
        loadHost: async () => h.host,
        createKernel: (() => h.kernel) as never,
      })
    ).rejects.toEqual({ code: 'db_corrupt', message: 'no backup' })
    await flushAll()
    expect(h.listeners.size).toBe(0)
  })
})

describe('main.tsx guardian wiring and Electron parity', () => {
  it('wires guardian layer only under Tauri and leaves Electron renderApp unchanged', () => {
    const main = readFileSync(join(REPO_ROOT, 'src/renderer/src/main.tsx'), 'utf8')
    expect(main).toContain('kernelBootErrorTitle(code)')
    expect(main).toContain('runtime.subscribeRestoredFromBackup(')
    expect(main).toContain('runtime.subscribeKernelError(setKernelError)')
    expect(main).toContain(
      'installHostBridge(runtime.bridge, runtime.onReconnect, runtime.dispatchNavigate)'
    )
    expect(main).toContain('renderApp(<TauriGuardianLayer runtime={runtime} />)')
    const electronBranch = main.slice(main.indexOf('} else {'))
    expect(electronBranch).toContain('renderApp()')
    expect(electronBranch).not.toContain('TauriGuardianLayer')
  })
})
