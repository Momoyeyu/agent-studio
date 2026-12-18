import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'

type SignalOutcome = 'ok' | 'esrch' | 'eperm'
type SignalCall = { pid: number; signal: string | number | undefined }
const GRACEFUL = { graceful: true, waitMs: 500 }

const errorWithCode = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(code), { code })

const withPlatform = async <T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await run()
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor)
  }
}

const mockProcessKill = (handler: (call: SignalCall) => SignalOutcome) => {
  const calls: SignalCall[] = []
  const spy = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number
  ) => {
    const call = { pid, signal }
    calls.push(call)
    const outcome = handler(call)
    if (outcome === 'esrch') throw errorWithCode('ESRCH')
    if (outcome === 'eperm') throw errorWithCode('EPERM')
    return true
  }) as typeof process.kill)
  return { spy, calls }
}

const createFakeProc = (pid: number, onKill?: (signal?: string) => void) => {
  const exitListeners: Array<(event: { exitCode: number }) => void> = []
  const kill = vi.fn((signal?: string) => onKill?.(signal))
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
  let rejectExit: ((error: Error) => void) | null = null
  const exitPromise = new Promise<void>((resolve, reject) => {
    resolveExit = resolve
    rejectExit = reject
  })
  let exited = false
  const emitExit = (exitCode = 0) => {
    if (exited) return
    exited = true
    for (const listener of exitListeners) listener({ exitCode })
    resolveExit?.()
  }
  const reject = (error = new Error('exit failed')) => {
    exited = true
    rejectExit?.(error)
  }
  const liveNode = { proc, exitPromise } as unknown as LiveNode
  return { proc, kill, write, liveNode, emitExit, reject }
}

describe('PtyProcessSupervisor process-group force kill and post-exit sweep', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('escalates to a process-group SIGKILL at 1500ms instead of signalling only the leader', async () => {
    const fake = createFakeProc(4242)
    const { calls } = mockProcessKill(({ signal }) => {
      if (signal === 0) return 'esrch'
      return 'ok'
    })
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      let stopped = false
      const stopping = supervisor.stop(fake.liveNode).then(() => {
        stopped = true
      })
      expect(calls).toEqual([{ pid: -4242, signal: 'SIGHUP' }])
      expect(fake.kill).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1499)
      expect(calls.map((c) => c.signal)).toEqual(['SIGHUP'])
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toContainEqual({ pid: -4242, signal: 'SIGKILL' })
      expect(fake.kill).not.toHaveBeenCalled()
      expect(stopped).toBe(false)

      await vi.advanceTimersByTimeAsync(100)
      fake.emitExit(0)
      await stopping
      expect(stopped).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      const countAfterExit = calls.length
      await vi.advanceTimersByTimeAsync(3000)
      expect(calls).toHaveLength(countAfterExit)
      expect(fake.kill).not.toHaveBeenCalled()
    })
  })

  it('sweeps surviving group members when the leader exits during the SIGHUP grace period', async () => {
    const fake = createFakeProc(5252)
    const { calls } = mockProcessKill(() => 'ok')
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(fake.liveNode)
      await vi.advanceTimersByTimeAsync(100)
      fake.emitExit(0)
      await stopping

      expect(calls).toEqual([
        { pid: -5252, signal: 'SIGHUP' },
        { pid: -5252, signal: 0 },
        { pid: -5252, signal: 'SIGKILL' },
      ])
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(3000)
      expect(calls).toHaveLength(3)
    })
  })

  it('treats an EPERM probe as a surviving group and sweeps it with SIGKILL', async () => {
    const fake = createFakeProc(5353)
    const { calls } = mockProcessKill(({ signal }) => (signal === 0 ? 'eperm' : 'ok'))
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(fake.liveNode)
      await vi.advanceTimersByTimeAsync(50)
      fake.emitExit(0)
      await stopping
      expect(calls).toContainEqual({ pid: -5353, signal: 0 })
      expect(calls).toContainEqual({ pid: -5353, signal: 'SIGKILL' })
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('skips the sweep when the group probe reports ESRCH', async () => {
    const fake = createFakeProc(5454)
    const { calls } = mockProcessKill(({ signal }) => (signal === 0 ? 'esrch' : 'ok'))
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(fake.liveNode)
      await vi.advanceTimersByTimeAsync(50)
      fake.emitExit(0)
      await stopping
      expect(calls).toEqual([
        { pid: -5454, signal: 'SIGHUP' },
        { pid: -5454, signal: 0 },
      ])
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('sweeps the group when the leader exits after the grace window but before the SIGKILL timer', async () => {
    const fake = createFakeProc(5555)
    const { calls } = mockProcessKill(() => 'ok')
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      let stopped = false
      const stopping = supervisor.stop(fake.liveNode).then(() => {
        stopped = true
      })
      await vi.advanceTimersByTimeAsync(450)
      expect(stopped).toBe(false)
      await vi.advanceTimersByTimeAsync(50)
      fake.emitExit(0)
      await stopping
      expect(stopped).toBe(true)
      expect(calls).toEqual([
        { pid: -5555, signal: 'SIGHUP' },
        { pid: -5555, signal: 0 },
        { pid: -5555, signal: 'SIGKILL' },
      ])
      expect(fake.kill).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(3000)
      expect(calls).toHaveLength(3)
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('sweeps the group and settles when the exit promise rejects during the race', async () => {
    const fake = createFakeProc(5858)
    const { calls } = mockProcessKill(() => 'ok')
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(fake.liveNode)
      await vi.advanceTimersByTimeAsync(450)
      fake.reject(new Error('exit failed'))
      await stopping
      expect(calls).toContainEqual({ pid: -5858, signal: 0 })
      expect(calls).toContainEqual({ pid: -5858, signal: 'SIGKILL' })
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('does not fall back to proc.kill when the sweep SIGKILL reports ESRCH, but falls back for other errors', async () => {
    const esrchFake = createFakeProc(5656)
    mockProcessKill(({ signal }) => {
      if (signal === 'SIGKILL') return 'esrch'
      return 'ok'
    })
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(esrchFake.liveNode)
      await vi.advanceTimersByTimeAsync(50)
      esrchFake.emitExit(0)
      await stopping
      expect(esrchFake.kill).not.toHaveBeenCalled()
    })

    vi.restoreAllMocks()
    const epermFake = createFakeProc(5757)
    mockProcessKill(({ signal }) => {
      if (signal === 'SIGKILL') return 'eperm'
      return 'ok'
    })
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      const stopping = supervisor.stop(epermFake.liveNode)
      await vi.advanceTimersByTimeAsync(50)
      epermFake.emitExit(0)
      await stopping
      expect(epermFake.kill).toHaveBeenCalledWith('SIGKILL')
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('never sends a group signal for invalid or self pids, falling back to proc.kill', async () => {
    const dangerousPids = [1, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, process.pid]
    await withPlatform('linux', async () => {
      for (const pid of dangerousPids) {
        const { spy } = mockProcessKill(() => 'ok')
        const fake = createFakeProc(pid)
        const supervisor = new PtyProcessSupervisor()
        const stopping = supervisor.stop(fake.liveNode)
        await vi.advanceTimersByTimeAsync(1600)
        fake.emitExit(0)
        await stopping
        expect(spy, `process.kill for pid ${pid}`).not.toHaveBeenCalled()
        expect(fake.kill).toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        spy.mockRestore()
      }
    })
  })

  it('bounds a never-exiting leader at 2500ms and still clears its timers', async () => {
    const fake = createFakeProc(6363)
    const { calls } = mockProcessKill(() => 'ok')
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()
      let stopped = false
      const stopping = supervisor.stop(fake.liveNode).then(() => {
        stopped = true
      })
      await vi.advanceTimersByTimeAsync(1500)
      expect(calls).toContainEqual({ pid: -6363, signal: 'SIGKILL' })
      await vi.advanceTimersByTimeAsync(999)
      expect(stopped).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await stopping
      expect(stopped).toBe(true)
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('killOrphan signals the process group and handles ESRCH and EPERM failures', async () => {
    await withPlatform('linux', async () => {
      const supervisor = new PtyProcessSupervisor()

      const okFake = createFakeProc(6060)
      const { spy } = mockProcessKill(() => 'ok')
      await supervisor.killOrphan(okFake.proc)
      expect(spy).toHaveBeenCalledWith(-6060, 'SIGKILL')
      expect(okFake.kill).not.toHaveBeenCalled()
      vi.restoreAllMocks()

      const esrchFake = createFakeProc(6161)
      mockProcessKill(() => 'esrch')
      await supervisor.killOrphan(esrchFake.proc)
      expect(esrchFake.kill).not.toHaveBeenCalled()
      vi.restoreAllMocks()

      const epermFake = createFakeProc(6262)
      mockProcessKill(() => 'eperm')
      await supervisor.killOrphan(epermFake.proc)
      expect(epermFake.kill).toHaveBeenCalledWith('SIGKILL')
      vi.restoreAllMocks()

      for (const pid of [1, 0, -1, 1.5, Number.NaN, process.pid]) {
        const { spy } = mockProcessKill(() => 'ok')
        const fake = createFakeProc(pid)
        await supervisor.killOrphan(fake.proc)
        expect(spy, `killOrphan process.kill for pid ${pid}`).not.toHaveBeenCalled()
        expect(fake.kill).toHaveBeenCalled()
        spy.mockRestore()
      }
    })
  })
  it('graceful stop sweeps a surviving group after early exit and after SIGKILL escalation', async () => {
    await withPlatform('linux', async () => {
      for (const [pid, probe] of [
        [6440, 'ok'],
        [6441, 'eperm'],
      ] as const) {
        const fake = createFakeProc(pid)
        const { spy, calls } = mockProcessKill(({ signal }) => (signal === 0 ? probe : 'ok'))
        const stopping = new PtyProcessSupervisor().stop(fake.liveNode, GRACEFUL)
        expect(calls).toEqual([{ pid: -pid, signal: 'SIGTERM' }])
        await vi.advanceTimersByTimeAsync(100)
        fake.emitExit(0)
        await stopping
        expect(calls).toEqual([
          { pid: -pid, signal: 'SIGTERM' },
          { pid: -pid, signal: 0 },
          { pid: -pid, signal: 'SIGKILL' },
        ])
        expect(fake.kill).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        spy.mockRestore()
      }
      const fake = createFakeProc(6442)
      const { calls } = mockProcessKill(() => 'ok')
      const stopping = new PtyProcessSupervisor().stop(fake.liveNode, GRACEFUL)
      await vi.advanceTimersByTimeAsync(600)
      fake.emitExit(0)
      await stopping
      expect(calls).toEqual([
        { pid: -6442, signal: 'SIGTERM' },
        { pid: -6442, signal: 'SIGKILL' },
        { pid: -6442, signal: 0 },
        { pid: -6442, signal: 'SIGKILL' },
      ])
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })
  it('graceful stop skips the sweep on ESRCH and never falls back on group ESRCH', async () => {
    await withPlatform('linux', async () => {
      const fake = createFakeProc(6450)
      const { spy, calls } = mockProcessKill(({ signal }) => (signal === 0 ? 'esrch' : 'ok'))
      const stopping = new PtyProcessSupervisor().stop(fake.liveNode, GRACEFUL)
      await vi.advanceTimersByTimeAsync(50)
      fake.emitExit(0)
      await stopping
      expect(calls).toEqual([
        { pid: -6450, signal: 'SIGTERM' },
        { pid: -6450, signal: 0 },
      ])
      expect(fake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      spy.mockRestore()
      const escFake = createFakeProc(6451)
      const esc = mockProcessKill(({ signal }) => (signal === 'SIGTERM' ? 'ok' : 'esrch'))
      const escStopping = new PtyProcessSupervisor().stop(escFake.liveNode, GRACEFUL)
      await vi.advanceTimersByTimeAsync(600)
      escFake.emitExit(0)
      await escStopping
      expect(esc.calls).toEqual([
        { pid: -6451, signal: 'SIGTERM' },
        { pid: -6451, signal: 'SIGKILL' },
        { pid: -6451, signal: 0 },
      ])
      expect(escFake.kill).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})
