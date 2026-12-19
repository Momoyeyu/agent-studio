import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'

const execFileMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: execFileMock }
})

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const withPlatform = async <T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await run()
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor)
  }
}

const mockProcessKill = (alive: () => boolean) => {
  const calls: Array<{ pid: number; signal: string | number | undefined }> = []
  const spy = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number
  ) => {
    calls.push({ pid, signal })
    if (signal === 0 && !alive()) {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    }
    return true
  }) as typeof process.kill)
  return { spy, calls }
}

const createFakeProc = (pid: number, onKill?: (signal?: string) => void) => {
  const exitListeners: Array<(event: { exitCode: number }) => void> = []
  const kill = vi.fn((signal?: string) => {
    onKill?.(signal)
  })
  const write = vi.fn()
  const proc = {
    pid,
    cols: 80,
    rows: 24,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: () => ({ dispose: () => {} }),
    onExit: (listener: (event: { exitCode: number }) => void) => {
      exitListeners.push(listener)
      return { dispose: () => {} }
    },
    resize: () => {},
    clear: () => {},
    write,
    kill,
    pause: () => {},
    resume: () => {},
  } as unknown as IPty
  let resolveExit: (() => void) | null = null
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve
  })
  let exited = false
  const emitExit = (exitCode = 0) => {
    if (exited) return
    exited = true
    for (const listener of exitListeners) listener({ exitCode })
    resolveExit?.()
  }
  const liveNode = { proc, exitPromise } as unknown as LiveNode
  return { proc, kill, write, liveNode, emitExit }
}

describe('PtyProcessSupervisor Windows process-tree cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    execFileMock.mockReset()
    execFileMock.mockImplementation(
      (_file: string, _args: string[], _options: unknown, callback?: ExecCallback) => {
        callback?.(null, '', '')
        return {} as never
      }
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('walks the child tree with taskkill before killing the live leader', async () => {
    const order: string[] = []
    execFileMock.mockImplementation(
      (file: string, args: string[], _options: unknown, callback?: ExecCallback) => {
        order.push(`exec:${file}:${args.join(' ')}`)
        callback?.(null, '', '')
        return {} as never
      }
    )
    const fake = createFakeProc(7100, () => {
      order.push('proc.kill')
      fake.emitExit(0)
    })
    mockProcessKill(() => true)
    await withPlatform('win32', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(fake.liveNode)
      await flushMicrotasks()
      expect(order).toEqual(['exec:taskkill:/pid 7100 /T /F', 'proc.kill'])
      await stopping
      expect(order).toEqual(['exec:taskkill:/pid 7100 /T /F', 'proc.kill'])
      expect(execFileMock).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('escalates with one awaited taskkill at 1500ms when the live leader survives', async () => {
    const fake = createFakeProc(7150)
    const { spy } = mockProcessKill(() => true)
    await withPlatform('win32', async () => {
      const supervisor = new PtyProcessSupervisor()
      let stopped = false
      const stopping = supervisor.stop(fake.liveNode).then(() => {
        stopped = true
      })
      await flushMicrotasks()
      expect(execFileMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1499)
      expect(stopped).toBe(false)
      expect(execFileMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      expect(execFileMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1000)
      await stopping
      expect(stopped).toBe(true)
      expect(execFileMock).toHaveBeenCalledTimes(2)
      expect(spy).toHaveBeenCalledWith(7150, 0)
      expect(fake.kill).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('skips taskkill and does not signal a group once the leader is already gone', async () => {
    const fake = createFakeProc(7160, () => fake.emitExit(0))
    const { spy } = mockProcessKill(() => false)
    await withPlatform('win32', async () => {
      const supervisor = new PtyProcessSupervisor()
      await supervisor.stop(fake.liveNode)
      expect(execFileMock).not.toHaveBeenCalled()
      expect(fake.kill).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls.every(([pid]) => pid >= 0)).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('runs taskkill before proc.kill after the graceful timeout', async () => {
    const order: string[] = []
    execFileMock.mockImplementation(
      (file: string, args: string[], _options: unknown, callback?: ExecCallback) => {
        order.push(`exec:${file}:${args.join(' ')}`)
        callback?.(null, '', '')
        return {} as never
      }
    )
    const fake = createFakeProc(7200, () => order.push('proc.kill'))
    mockProcessKill(() => true)
    await withPlatform('win32', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(fake.liveNode, { graceful: true, waitMs: 500 })
      await vi.advanceTimersByTimeAsync(499)
      expect(order).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      expect(order).toEqual(['exec:taskkill:/pid 7200 /T /F', 'proc.kill'])
      await vi.advanceTimersByTimeAsync(100)
      fake.emitExit(0)
      await stopping
      expect(fake.write).toHaveBeenCalledWith('\x03')
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('never runs taskkill for our own pid or invalid pids', async () => {
    mockProcessKill(() => true)
    await withPlatform('win32', async () => {
      for (const pid of [process.pid, 1, 0, -1, 1.5]) {
        const fake = createFakeProc(pid, () => fake.emitExit(0))
        const supervisor = new PtyProcessSupervisor()
        await supervisor.stop(fake.liveNode)
        await supervisor.killOrphan(fake.proc)
        expect(fake.kill).toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
      }
      expect(execFileMock).not.toHaveBeenCalled()
    })
  })

  it('killOrphan resolves only after taskkill has finished and proc.kill has run', async () => {
    const order: string[] = []
    let finishTaskkill: (() => void) | null = null
    execFileMock.mockImplementation(
      (file: string, args: string[], _options: unknown, callback?: ExecCallback) => {
        order.push(`exec:${file}:${args.join(' ')}`)
        finishTaskkill = () => callback?.(null, '', '')
        return {} as never
      }
    )
    const fake = createFakeProc(7300, () => order.push('proc.kill'))
    mockProcessKill(() => true)
    await withPlatform('win32', async () => {
      const supervisor = new PtyProcessSupervisor()
      let finished = false
      const orphan = supervisor.killOrphan(fake.proc).then(() => {
        finished = true
      })
      await flushMicrotasks()
      expect(order).toEqual(['exec:taskkill:/pid 7300 /T /F'])
      expect(finished).toBe(false)
      expect(fake.kill).not.toHaveBeenCalled()
      finishTaskkill?.()
      await orphan
      expect(finished).toBe(true)
      expect(order).toEqual(['exec:taskkill:/pid 7300 /T /F', 'proc.kill'])
      expect(fake.kill).toHaveBeenCalledTimes(1)
    })
  })
})
