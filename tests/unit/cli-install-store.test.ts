import { describe, expect, it, vi } from 'vitest'
import {
  describeCliInstallOutcome,
  resolveCliInstallButtonState,
  resolveManualInstallCommand,
  tailCliInstallOutput,
} from '../../src/renderer/src/cli-install-view.ts'
import { createCliInstallStore } from '../../src/renderer/src/store-cli-install.ts'
import {
  createStoreCollections,
  dispatchStudioEvent,
  type StoreEventHandlers,
} from '../../src/renderer/src/store-events.ts'
import type { CliInstallJob, CommandPreset } from '../../src/shared/types.ts'

const job = (overrides: Partial<CliInstallJob> = {}): CliInstallJob => ({
  preset_id: 'kimi',
  action: 'install',
  status: 'running',
  command: 'npm install -g @moonshot-ai/kimi-code',
  started_at: 1000,
  ...overrides,
})

const preset = (id: string, displayName: string, installHint?: string): CommandPreset => ({
  id,
  base_preset_id: null,
  display_name: displayName,
  command: id,
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
  ...(installHint ? { install_hint: installHint } : {}),
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const setup = (overrides: Partial<Parameters<typeof createCliInstallStore>[0]> = {}) => {
  const toast = { success: vi.fn(), error: vi.fn() }
  const onSucceeded = vi.fn()
  const installPreset = overrides.installPreset ?? vi.fn(async () => job())
  const listPresetInstalls = overrides.listPresetInstalls ?? vi.fn(async () => [])
  const store = createCliInstallStore({
    installPreset,
    listPresetInstalls,
    onSucceeded,
  })
  store.setToast(toast)
  store.rememberPresets([preset('kimi', 'Kimi Code'), preset('codex', 'Codex')])
  return { store, toast, onSucceeded, installPreset, listPresetInstalls }
}

const jobsOf = (store: ReturnType<typeof createCliInstallStore>) => store.getSnapshot().jobs

describe('CLI install button state, output tail, manual command and outcome copy', () => {
  it('maps installed / uninstalled / pending / running jobs to the compact button states', () => {
    expect(resolveCliInstallButtonState(false, undefined)).toEqual({
      action: 'install',
      label: '安装',
      loading: false,
    })
    expect(resolveCliInstallButtonState(true, undefined)).toEqual({
      action: 'update',
      label: '更新',
      loading: false,
    })
    expect(resolveCliInstallButtonState(undefined, undefined).action).toBe('update')
    expect(resolveCliInstallButtonState(false, undefined, true)).toEqual({
      action: 'install',
      label: '安装中…',
      loading: true,
    })
    expect(resolveCliInstallButtonState(true, job({ status: 'failed' }), true)).toEqual({
      action: 'update',
      label: '更新中…',
      loading: true,
    })
    expect(
      resolveCliInstallButtonState(false, job({ status: 'running', action: 'install' }))
    ).toEqual({ action: 'install', label: '安装中…', loading: true })
    expect(
      resolveCliInstallButtonState(true, job({ status: 'running', action: 'update' }))
    ).toEqual({ action: 'update', label: '更新中…', loading: true })
    expect(resolveCliInstallButtonState(true, job({ status: 'failed', action: 'update' }))).toEqual(
      {
        action: 'update',
        label: '更新',
        loading: false,
      }
    )
  })

  it('keeps only the trailing lines / chars of ANSI-stripped installer output', () => {
    expect(tailCliInstallOutput(undefined)).toBe('')
    expect(tailCliInstallOutput('   \n ')).toBe('')
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\r\n')
    expect(tailCliInstallOutput(lines, 3, 100)).toBe('line-18\nline-19\nline-20')
    expect(tailCliInstallOutput('abcdefghij', 5, 4)).toBe('ghij')
    expect(tailCliInstallOutput('10%\r\u001b[32m100%\u001b[0m\nnpm ERR! EACCES')).toBe(
      '10%\n100%\nnpm ERR! EACCES'
    )
  })

  it('prefers the exact failed command for manual copy and falls back to the docs hint', () => {
    expect(
      resolveManualInstallCommand(job(), preset('kimi', 'Kimi Code', 'Install Kimi Code: ...'))
    ).toBe('npm install -g @moonshot-ai/kimi-code')
    expect(
      resolveManualInstallCommand(
        job({ command: '  ' }),
        preset('kimi', 'Kimi Code', 'https://example.com/docs')
      )
    ).toBe('https://example.com/docs')
  })

  it('formats success and failure toast copy with the preset display name', () => {
    expect(describeCliInstallOutcome(job({ status: 'succeeded' }), 'Kimi Code')).toEqual({
      kind: 'success',
      message: 'Kimi Code 已安装',
    })
    expect(
      describeCliInstallOutcome(job({ action: 'update', status: 'succeeded' }), 'Kimi Code')
    ).toEqual({ kind: 'success', message: 'Kimi Code 已更新' })
    expect(
      describeCliInstallOutcome(job({ status: 'failed', error: 'exit 1' }), 'Kimi Code')
    ).toEqual({ kind: 'error', message: 'Kimi Code 安装失败：exit 1' })
  })
})

describe('CLI install job store transitions', () => {
  it('seeds hydrated history silently, then toasts once on running → succeeded and refreshes presets', async () => {
    const { store, toast, onSucceeded } = setup({
      listPresetInstalls: vi.fn(async () => [
        job({ preset_id: 'codex', status: 'succeeded', started_at: 10, finished_at: 20 }),
        job({ status: 'failed', started_at: 30, finished_at: 40, error: 'old failure' }),
      ]),
    })
    await store.hydrate()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(onSucceeded).not.toHaveBeenCalled()
    expect(jobsOf(store).codex?.status).toBe('succeeded')
    expect(jobsOf(store).kimi?.status).toBe('failed')

    store.applyLive(job({ status: 'running', started_at: 50 }))
    expect(toast.success).not.toHaveBeenCalled()
    store.applyLive(job({ status: 'succeeded', started_at: 50, finished_at: 60 }))
    store.applyLive(job({ status: 'succeeded', started_at: 50, finished_at: 60 }))
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Kimi Code 已安装')
    expect(onSucceeded).toHaveBeenCalledTimes(1)
  })

  it('toasts on running → failed, keeps the failure dismissed across reconnect hydration', async () => {
    const failed = job({ status: 'failed', started_at: 1, finished_at: 2, error: 'npm EACCES' })
    const { store, toast } = setup({ listPresetInstalls: vi.fn(async () => [failed]) })
    store.applyLive(job({ status: 'running', started_at: 1 }))
    store.dismiss('kimi')
    expect(jobsOf(store).kimi?.status).toBe('running')

    store.applyLive(failed)
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Kimi Code 安装失败：npm EACCES')
    expect(jobsOf(store).kimi?.status).toBe('failed')

    store.dismiss('kimi')
    expect(jobsOf(store).kimi).toBeUndefined()
    await store.hydrate()
    expect(jobsOf(store).kimi).toBeUndefined()
  })

  it('delivers the outcome toast and refresh when a live running job finishes during a WS reconnect', async () => {
    const done = job({ status: 'succeeded', started_at: 5, finished_at: 9 })
    const { store, toast, onSucceeded } = setup({ listPresetInstalls: vi.fn(async () => [done]) })
    store.applyLive(job({ status: 'running', started_at: 5 }))
    await store.hydrate()
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Kimi Code 已安装')
    expect(onSucceeded).toHaveBeenCalledTimes(1)
  })

  it('fails a forgotten running job silently after kernel restart so the row never spins forever', async () => {
    const { store, toast } = setup({ listPresetInstalls: vi.fn(async () => []) })
    store.applyLive(job({ status: 'running', started_at: 11 }))
    await store.hydrate()
    expect(jobsOf(store).kimi?.status).toBe('failed')
    expect(jobsOf(store).kimi?.error).toBe('安装已中断（内核已重启）')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('clears pending once start() returns running so a kernel restart interrupts it and allows retry/dismiss', async () => {
    const installPreset = vi
      .fn<(id: string) => Promise<CliInstallJob>>()
      .mockResolvedValueOnce(job({ status: 'running', started_at: 21 }))
      .mockResolvedValueOnce(job({ status: 'running', started_at: 22 }))
    const { store } = setup({ installPreset, listPresetInstalls: vi.fn(async () => []) })

    await store.start('kimi', 'install')
    expect(store.getSnapshot().pending.has('kimi')).toBe(false)
    expect(jobsOf(store).kimi?.status).toBe('running')

    await store.hydrate()
    expect(jobsOf(store).kimi?.status).toBe('failed')
    expect(jobsOf(store).kimi?.error).toBe('安装已中断（内核已重启）')

    await store.start('kimi', 'install')
    expect(installPreset).toHaveBeenCalledTimes(2)
    expect(jobsOf(store).kimi?.started_at).toBe(22)

    store.applyLive(job({ status: 'failed', started_at: 22, finished_at: 23, error: 'exit 1' }))
    store.dismiss('kimi')
    expect(jobsOf(store).kimi).toBeUndefined()
  })

  it('toasts exactly once when the install RPC itself returns an already-succeeded job', async () => {
    const { store, toast, onSucceeded } = setup({
      installPreset: vi.fn(async () =>
        job({ status: 'succeeded', started_at: 31, finished_at: 32 })
      ),
    })
    await store.start('kimi', 'install')
    expect(store.getSnapshot().pending.has('kimi')).toBe(false)
    expect(jobsOf(store).kimi?.status).toBe('succeeded')
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Kimi Code 已安装')
    expect(onSucceeded).toHaveBeenCalledTimes(1)
  })

  it('exposes pending state during the RPC round-trip and still toasts once when WS finishes first', async () => {
    const reply = deferred<CliInstallJob>()
    const { store, toast, onSucceeded, installPreset } = setup({
      installPreset: vi.fn(() => reply.promise),
    })
    const starting = store.start('kimi', 'install')
    expect(store.getSnapshot().pending.has('kimi')).toBe(true)
    await store.start('kimi', 'install')
    expect(installPreset).toHaveBeenCalledTimes(1)

    store.applyLive(job({ status: 'succeeded', started_at: 1000, finished_at: 1005 }))
    reply.resolve(job({ status: 'running', started_at: 1000 }))
    await starting

    expect(store.getSnapshot().pending.has('kimi')).toBe(false)
    expect(jobsOf(store).kimi?.status).toBe('succeeded')
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Kimi Code 已安装')
    expect(onSucceeded).toHaveBeenCalledTimes(1)
  })

  it('surfaces RPC rejections and allows a later retry', async () => {
    const installPreset = vi
      .fn<(id: string) => Promise<CliInstallJob>>()
      .mockRejectedValueOnce(new Error('preset is not installable'))
      .mockResolvedValueOnce(job({ action: 'update', status: 'running', started_at: 2 }))
    const { store, toast } = setup({ installPreset })

    await store.start('kimi', 'update')
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('preset is not installable')
    expect(store.getSnapshot().pending.has('kimi')).toBe(false)

    await store.start('kimi', 'update')
    expect(jobsOf(store).kimi?.status).toBe('running')
    store.applyLive(job({ action: 'update', status: 'succeeded', started_at: 2, finished_at: 4 }))
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('Kimi Code 已更新')
  })

  it('does not toast for a terminal event whose running state was never observed here', () => {
    const { store, toast, onSucceeded } = setup()
    store.applyLive(job({ preset_id: 'codex', status: 'succeeded', started_at: 7, finished_at: 8 }))
    expect(toast.success).not.toHaveBeenCalled()
    expect(onSucceeded).toHaveBeenCalledTimes(1)
    expect(jobsOf(store).codex?.status).toBe('succeeded')
  })

  it('routes cli_install WS events through dispatchStudioEvent to notifyCliInstall', () => {
    const notifyCliInstall = vi.fn()
    const handlers = { notifyCliInstall } as unknown as StoreEventHandlers
    const payload = job({ status: 'running' })
    dispatchStudioEvent(createStoreCollections(), { type: 'cli_install', job: payload }, handlers)
    expect(notifyCliInstall).toHaveBeenCalledExactlyOnceWith(payload)
  })
})
