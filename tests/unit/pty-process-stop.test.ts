import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const T0 = 1_700_000_000_000
const TASK_ID = '11111111-1111-4111-8111-111111111111'
const SESSION_ID = '22222222-2222-4222-8222-222222222222'
const SANDBOX_PREFIX = 'as-stoprace-'

const withPlatform = async <T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return await run()
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor)
  }
}

const createScriptedProc = () => {
  const exitListeners: Array<(event: { exitCode: number; signal?: number }) => void> = []
  const kill = vi.fn()
  const write = vi.fn()
  const proc: IPty = {
    pid: -1,
    cols: 80,
    rows: 24,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: () => ({ dispose: () => {} }),
    onExit: (listener) => {
      exitListeners.push(listener)
      return { dispose: () => {} }
    },
    resize: () => {},
    clear: () => {},
    write,
    kill,
    pause: () => {},
    resume: () => {},
  }
  let exitedAt: number | null = null
  return {
    proc,
    kill,
    write,
    get exitedAt() {
      return exitedAt
    },
    emitExit: (exitCode = 0) => {
      if (exitedAt !== null) return
      exitedAt = Date.now()
      for (const listener of exitListeners) listener({ exitCode })
    },
  }
}

const tempDirs: string[] = []
const sessions: Array<{ db: StudioDb; pty: PtyManager }> = []

const setup = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), SANDBOX_PREFIX)))
  tempDirs.push(dir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  sessions.push({ db, pty })
  pty.setFocusedNodes(new Set(['n-other']))
  const project = db.createProject({ name: 'stop-race', root_dir: dir })
  const base = {
    task_id: TASK_ID,
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: dir,
    unread_count: 0,
    sort_order: 0,
    last_active_at: null,
    exit_code: null,
  }
  const root: AgentNode = {
    ...base,
    id: 'n-root',
    parent_id: null,
    name: 'leader',
    role: 'leader',
    status: 'idle',
    session_id: '33333333-3333-4333-8333-333333333333',
    created_at: T0,
    updated_at: T0,
  }
  db.insertTaskWithRoot(
    {
      id: TASK_ID,
      project_id: project.id,
      name: 'stop-race-task',
      root_node_id: root.id,
      created_at: T0,
      updated_at: T0,
    },
    root,
    'root-auth-token'
  )
  const { node: worker } = db.createNode({
    ...base,
    id: 'n-worker',
    parent_id: root.id,
    name: 'worker',
    role: 'worker',
    status: 'idle',
    session_id: SESSION_ID,
  })
  const { node: peer } = db.createNode({
    ...base,
    id: 'n-peer',
    parent_id: root.id,
    name: 'peer',
    role: 'worker',
    status: 'stopped',
    session_id: null,
  })
  return { dir, db, pty, worker, peer }
}

const finishAll = async (pty: PtyManager, procs: Array<ReturnType<typeof createScriptedProc>>) => {
  for (const item of procs) item.kill.mockImplementation(() => item.emitExit(0))
  await pty.stopAll({ permanent: true })
}

describe('PtyProcessSupervisor real-exit stop semantics (BUG-V079-03)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    for (const { db, pty } of sessions.splice(0)) {
      await pty.flushPendingLogs()
      db.close()
    }
    const sandboxRoot = `${realpathSync(tmpdir())}/`
    for (const dir of tempDirs.splice(0)) {
      if (!existsSync(dir)) continue
      const real = realpathSync.native(dir)
      if (real.startsWith(`${sandboxRoot}${SANDBOX_PREFIX}`) && real.length > sandboxRoot.length) {
        rmSync(real, { recursive: true, force: true })
      }
    }
  })

  it('(a) concurrent stop() + start() waits past 450ms for the 800ms SIGHUP exit and cleans up once', async () => {
    const { pty, worker } = setup()
    const first = createScriptedProc()
    const second = createScriptedProc()
    const spawnTimes: number[] = []
    let spawnCount = 0
    const spawnSpy = vi
      .spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockImplementation(async () => {
        spawnTimes.push(Date.now())
        spawnCount += 1
        return spawnCount === 1 ? first.proc : second.proc
      })
    await pty.start(worker.id)
    const disposeSpy = vi.spyOn(pty.screen, 'dispose')

    let stopped = false
    const stopping = pty.stop(worker.id).then(() => {
      stopped = true
    })
    const starting = pty.start(worker.id)
    expect(first.kill).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(450)
    expect(stopped).toBe(false)
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(disposeSpy).not.toHaveBeenCalled()
    expect(pty.liveNodes.get(worker.id)?.proc).toBe(first.proc)

    await vi.advanceTimersByTimeAsync(350)
    first.emitExit(0)
    await stopping
    await starting
    expect(first.exitedAt).toBe(T0 + 800)
    expect(spawnTimes[1]).toBeGreaterThanOrEqual(first.exitedAt ?? Number.POSITIVE_INFINITY)
    expect(spawnSpy).toHaveBeenCalledTimes(2)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(pty.isLive(worker.id)).toBe(true)

    first.emitExit(0)
    await vi.advanceTimersByTimeAsync(2500)
    expect(first.kill).toHaveBeenCalledTimes(1)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(pty.liveNodes.get(worker.id)?.proc).toBe(second.proc)
    await finishAll(pty, [second])
  })

  it('(a2) deliverMessage during an 800ms SIGHUP exit never overlaps the resumed session', async () => {
    const { db, pty, worker, peer } = setup()
    const first = createScriptedProc()
    const second = createScriptedProc()
    const spawnTimes: number[] = []
    let spawnCount = 0
    const spawnSpy = vi
      .spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockImplementation(async () => {
        spawnTimes.push(Date.now())
        spawnCount += 1
        return spawnCount === 1 ? first.proc : second.proc
      })
    await pty.start(worker.id)
    const disposeSpy = vi.spyOn(pty.screen, 'dispose')
    vi.spyOn(pty, 'waitUntilReadyForRecovery').mockResolvedValue({ ready: true, incarnation: 2 })
    vi.spyOn(pty, 'submitPrompt').mockImplementation(async (_id, _text, options) => {
      options?.onDelivered?.()
      return 'delivered'
    })

    const stopping = pty.stop(worker.id)
    const msg = db.insertMessage({
      task_id: worker.task_id,
      from_node_id: peer.id,
      to_node_id: worker.id,
      kind: 'send',
      body: 'ping',
    })
    const delivery = pty.wakes.deliverMessage({
      target: db.getNode(worker.id) as AgentNode,
      messageId: msg.id,
      payload: 'ping',
      fromNode: peer,
      kind: 'send',
    })
    await vi.advanceTimersByTimeAsync(450)
    expect(spawnSpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(350)
    first.emitExit(0)
    await stopping
    expect(await delivery).toMatchObject({ delivery: 'delivered' })
    expect(spawnTimes[1]).toBeGreaterThanOrEqual(first.exitedAt ?? Number.POSITIVE_INFINITY)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    await finishAll(pty, [second])
  })

  it('(b) fast SIGHUP exit (100ms) resolves immediately and cancels the 1500ms SIGKILL timer', async () => {
    const { pty, worker } = setup()
    const first = createScriptedProc()
    first.kill.mockImplementation(() => {
      setTimeout(() => first.emitExit(0), 100)
    })
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockResolvedValue(first.proc)
    await pty.start(worker.id)

    let stopped = false
    const stopping = pty.stop(worker.id).then(() => {
      stopped = true
    })
    await vi.advanceTimersByTimeAsync(99)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
    expect(stopped).toBe(true)
    expect(pty.isLive(worker.id)).toBe(false)

    await vi.advanceTimersByTimeAsync(3000)
    expect(first.kill).toHaveBeenCalledTimes(1)
    expect(first.kill).not.toHaveBeenCalledWith('SIGKILL')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('(c) ignored SIGHUP escalates to SIGKILL at 1500ms and waits for real exit, with a bounded fallback', async () => {
    const { pty, worker } = setup()
    const first = createScriptedProc()
    const hung = createScriptedProc()
    let spawnCount = 0
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async () => {
      spawnCount += 1
      return spawnCount === 1 ? first.proc : hung.proc
    })
    await withPlatform('linux', async () => {
      await pty.start(worker.id)

      let stopped = false
      const stopping = pty.stop(worker.id).then(() => {
        stopped = true
      })
      await vi.advanceTimersByTimeAsync(1499)
      expect(stopped).toBe(false)
      expect(first.kill).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(first.kill).toHaveBeenCalledTimes(2)
      expect(first.kill).toHaveBeenLastCalledWith('SIGKILL')
      expect(stopped).toBe(false)

      await vi.advanceTimersByTimeAsync(300)
      first.emitExit(0)
      await stopping
      expect(stopped).toBe(true)
      expect(vi.getTimerCount()).toBe(0)

      await pty.start(worker.id)
      let hungStopped = false
      const hungStopping = pty.stop(worker.id).then(() => {
        hungStopped = true
      })
      await vi.advanceTimersByTimeAsync(2499)
      expect(hungStopped).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await hungStopping
      expect(hungStopped).toBe(true)
      expect(hung.kill).toHaveBeenLastCalledWith('SIGKILL')
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('(d) stopGracefully waits for real exit after SIGKILL on POSIX and Windows and clears timers', async () => {
    const { pty, worker } = setup()
    const posixProc = createScriptedProc()
    const winProc = createScriptedProc()
    let spawnCount = 0
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async () => {
      spawnCount += 1
      return spawnCount === 1 ? posixProc.proc : winProc.proc
    })
    await pty.start(worker.id)

    await withPlatform('linux', async () => {
      let posixStopped = false
      const posixStop = pty.stop(worker.id, { graceful: true, waitMs: 500 }).then(() => {
        posixStopped = true
      })
      expect(posixProc.kill).toHaveBeenCalledWith('SIGTERM')
      await vi.advanceTimersByTimeAsync(500)
      expect(posixProc.kill).toHaveBeenLastCalledWith('SIGKILL')
      expect(posixStopped).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      posixProc.emitExit(0)
      await posixStop
      expect(posixStopped).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    await pty.start(worker.id)
    await withPlatform('win32', async () => {
      let winStopped = false
      const winStop = pty.stop(worker.id, { graceful: true, waitMs: 500 }).then(() => {
        winStopped = true
      })
      expect(winProc.write).toHaveBeenCalledWith('\x03')
      await vi.advanceTimersByTimeAsync(500)
      expect(winProc.kill).toHaveBeenCalledTimes(1)
      expect(winStopped).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      winProc.emitExit(0)
      await winStop
      expect(winStopped).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})
