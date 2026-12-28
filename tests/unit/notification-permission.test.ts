import { describe, expect, it, vi } from 'vitest'
import type { NotificationPermissionState } from '../../src/renderer/src/bridge/tauri-host.ts'
import type {
  NotificationPermissionHost,
  NotificationPermissionHostLoader,
} from '../../src/renderer/src/notification-permission.ts'

type PermissionModule = typeof import('../../src/renderer/src/notification-permission.ts')
type StateReader = () => Promise<NotificationPermissionState>

interface MockHostOptions {
  readonly initialState?: NotificationPermissionState
  readonly requestResult?: NotificationPermissionState | Promise<NotificationPermissionState>
}

const loadModule = async (): Promise<PermissionModule> => {
  vi.resetModules()
  return import('../../src/renderer/src/notification-permission.ts')
}

const createMockHost = (options: MockHostOptions = {}) => {
  const getNotificationPermission = vi.fn<StateReader>(() =>
    Promise.resolve(options.initialState ?? 'default')
  )
  const requestNotificationPermission = vi.fn<StateReader>(() =>
    Promise.resolve(options.requestResult ?? 'granted')
  )
  const host: NotificationPermissionHost = {
    getNotificationPermission,
    requestNotificationPermission,
  }
  const loadHost = vi.fn<NotificationPermissionHostLoader>(() => Promise.resolve(host))
  return { loadHost, getNotificationPermission, requestNotificationPermission }
}

const createDeferred = <T>() => {
  let resolvePromise: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve()
  }
}

describe('shouldShowNotificationPermissionHint', () => {
  it('shows the hint only once permission is read and is not granted', async () => {
    const mod = await loadModule()

    expect(mod.shouldShowNotificationPermissionHint(null)).toBe(false)
    expect(mod.shouldShowNotificationPermissionHint('granted')).toBe(false)
    expect(mod.shouldShowNotificationPermissionHint('denied')).toBe(true)
    expect(mod.shouldShowNotificationPermissionHint('default')).toBe(true)
  })
})

describe('ensureNotificationPermission', () => {
  it('skips requesting when desktop notifications are disabled', async () => {
    const mod = await loadModule()
    const defaultHost = createMockHost({ initialState: 'default' })
    const deniedHost = createMockHost({ initialState: 'denied' })

    await expect(mod.ensureNotificationPermission(false, defaultHost.loadHost)).resolves.toBe(
      'default'
    )
    await expect(mod.ensureNotificationPermission(false, deniedHost.loadHost)).resolves.toBe(
      'denied'
    )
    expect(defaultHost.requestNotificationPermission).not.toHaveBeenCalled()
    expect(deniedHost.requestNotificationPermission).not.toHaveBeenCalled()
  })

  it('skips requesting when permission is already granted', async () => {
    const mod = await loadModule()
    const { loadHost, requestNotificationPermission } = createMockHost({
      initialState: 'granted',
    })

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('granted')
    expect(requestNotificationPermission).not.toHaveBeenCalled()
  })

  it('skips requesting when permission is already denied', async () => {
    const mod = await loadModule()
    const { loadHost, requestNotificationPermission } = createMockHost({
      initialState: 'denied',
    })

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('denied')
    expect(requestNotificationPermission).not.toHaveBeenCalled()
  })

  it('requests permission once and resolves to granted when the user allows it', async () => {
    const mod = await loadModule()
    const { loadHost, getNotificationPermission, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: 'granted',
    })

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('granted')
    expect(getNotificationPermission).toHaveBeenCalledTimes(1)
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('requests permission once and resolves to denied when the user blocks it', async () => {
    const mod = await loadModule()
    const { loadHost, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: 'denied',
    })

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('denied')
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('prompts at most once per session while permission stays default', async () => {
    const mod = await loadModule()
    const { loadHost, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: 'default',
    })

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('default')
    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('default')
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('dedupes concurrent calls into a single in-flight permission request', async () => {
    const mod = await loadModule()
    const deferred = createDeferred<NotificationPermissionState>()
    const { loadHost, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: deferred.promise,
    })

    const pending = Promise.all([
      mod.ensureNotificationPermission(true, loadHost),
      mod.ensureNotificationPermission(true, loadHost),
    ])

    await flushMicrotasks()
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)

    deferred.resolve('granted')
    await expect(pending).resolves.toEqual(['granted', 'granted'])
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('lets a read-only caller observe an already-open prompt instead of stale state', async () => {
    const mod = await loadModule()
    const deferred = createDeferred<NotificationPermissionState>()
    const { loadHost, getNotificationPermission, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: deferred.promise,
    })

    const prompting = mod.ensureNotificationPermission(true, loadHost)
    await flushMicrotasks()
    const observing = mod.ensureNotificationPermission(false, loadHost)
    await flushMicrotasks()

    deferred.resolve('granted')
    await expect(prompting).resolves.toEqual('granted')
    await expect(observing).resolves.toEqual('granted')
    expect(getNotificationPermission).toHaveBeenCalledTimes(1)
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('clears the settled in-flight request and re-reads permission on later calls', async () => {
    const mod = await loadModule()
    const { loadHost, getNotificationPermission, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: 'granted',
    })

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('granted')
    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('default')
    expect(getNotificationPermission).toHaveBeenCalledTimes(3)
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('returns default when loadHost rejects and still prompts on a later call', async () => {
    const mod = await loadModule()
    const failingLoader = vi.fn<NotificationPermissionHostLoader>(() =>
      Promise.reject(new Error('bridge unavailable'))
    )

    await expect(mod.ensureNotificationPermission(true, failingLoader)).resolves.toBe('default')

    const { loadHost, requestNotificationPermission } = createMockHost({
      initialState: 'default',
      requestResult: 'granted',
    })
    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('granted')
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })

  it('returns default without requesting when reading permission rejects', async () => {
    const mod = await loadModule()
    const { loadHost, getNotificationPermission, requestNotificationPermission } = createMockHost()
    getNotificationPermission.mockRejectedValue(new Error('read failed'))

    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('default')
    expect(requestNotificationPermission).not.toHaveBeenCalled()
  })

  it('clears the in-flight request when requesting rejects and keeps the guard', async () => {
    const mod = await loadModule()
    const { loadHost, getNotificationPermission, requestNotificationPermission } = createMockHost({
      initialState: 'default',
    })
    requestNotificationPermission.mockRejectedValue(new Error('prompt failed'))

    await expect(mod.ensureNotificationPermission(true, loadHost)).rejects.toThrow('prompt failed')
    await expect(mod.ensureNotificationPermission(true, loadHost)).resolves.toBe('default')
    expect(getNotificationPermission).toHaveBeenCalledTimes(3)
    expect(requestNotificationPermission).toHaveBeenCalledTimes(1)
  })
})
