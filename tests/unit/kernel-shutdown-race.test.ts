import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliAvailability } from '../../src/kernel/cli-availability.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { PtyLifecycle } from '../../src/kernel/pty-lifecycle.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyReadinessMonitor } from '../../src/kernel/pty-readiness.ts'
import type { LiveNode, LiveNodeLookup } from '../../src/kernel/pty-types.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const fakeProc = (pid: number) => {
  const dataCallbacks: Array<(data: string) => void> = []
  const exitCallbacks: Array<(ev: { exitCode: number; signal?: number }) => void> = []
  const proc = {
    pid,
    cols: 80,
    rows: 24,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: (cb: (data: string) => void) => {
      dataCallbacks.push(cb)
      return { dispose: () => undefined }
    },
    onExit: (cb: (ev: { exitCode: number; signal?: number }) => void) => {
      exitCallbacks.push(cb)
      return { dispose: () => undefined }
    },
  }
  return { proc: proc as unknown as IPty, dataCallbacks, exitCallbacks, kill: proc.kill }
}

const seedRoot = (db: StudioDb, cwd: string, status: AgentNode['status'] = 'starting') => {
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'n-root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status,
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: 't-1',
      project_id: project.id,
      name: 't-1',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'node-secret'
  )
  return root
}

const stubSupervisor = (pty: PtyManager, spawnImpl: () => Promise<IPty>) => {
  const killOrphan = vi.fn()
  const supervisor = { spawn: vi.fn(spawnImpl), killOrphan, stop: vi.fn(async () => undefined) }
  ;(pty as unknown as { processes: typeof supervisor }).processes = supervisor
  return supervisor
}

it('releases the database lock on parent EOF while the control server is still binding', () => {
  const home = makeDir('studio-early-eof-')
  const holdListen = `
    import { Server } from 'node:http'
    Server.prototype.listen = function () {
      process.stdout.write('binding')
      setInterval(() => {}, 1000)
      return this
    }
  `
  const entry = resolve(import.meta.dirname, '../../src/kernel/index.ts')
  const preload = `data:text/javascript,${encodeURIComponent(holdListen)}`
  const args = ['--experimental-transform-types', '--import', preload, entry]
  const result = execFileSync(process.execPath, args, {
    cwd: home,
    input: '',
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ZDOTDIR: home,
      AGENT_STUDIO_HOME: home,
      AGENT_STUDIO_DB: join(home, 'studio.db'),
      AGENT_STUDIO_SKILL_HOME: join(home, 'skills'),
    },
  })
  expect(result).toBe('binding')
  expect(existsSync(join(home, 'kernel.lock'))).toBe(false)
})

describe('PtyManager shutdown vs in-flight start race', () => {
  it('cancels and drains starts suspended in env resolution and spawn, keeping starting status for recovery', async () => {
    vi.stubEnv('HOME', makeDir('studio-s2-home-'))
    const cwd = makeDir('studio-s2-cwd-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const root = seedRoot(db, cwd)
    const worker = db.createNode({
      id: 'n-worker',
      task_id: 't-1',
      parent_id: root.id,
      name: 'n-worker',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd,
      status: 'starting',
      session_id: null,
      last_active_at: null,
      exit_code: null,
    }).node

    const envGate = deferred<Record<string, string>>()
    let envEntered!: () => void
    const envEnteredPromise = new Promise<void>((r) => {
      envEntered = r
    })
    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      (node) => {
        if (node.id === root.id) {
          envEntered()
          return envGate.promise
        }
        return {}
      }
    )
    const spawnGate = deferred<IPty>()
    const lateProc = fakeProc(99999991)
    const supervisor = stubSupervisor(pty, () => spawnGate.promise)

    const startRoot = pty.start(root.id)
    await envEnteredPromise
    const startWorker = pty.start(worker.id)
    await vi.waitFor(() => expect(supervisor.spawn).toHaveBeenCalledTimes(1))

    let stopped = false
    const stopAll = pty.stopAll({ graceful: true, waitMs: 10 }).then(() => {
      stopped = true
    })

    await expect(pty.start(root.id)).rejects.toThrow('Kernel is shutting down')

    envGate.resolve({})
    spawnGate.resolve(lateProc.proc)
    await Promise.all([startRoot, startWorker, stopAll])

    expect(stopped).toBe(true)
    expect(supervisor.killOrphan).toHaveBeenCalledWith(lateProc.proc)
    expect(pty.liveNodes.size).toBe(0)
    expect(db.getNode(root.id)?.status).toBe('starting')
    expect(db.getNode(worker.id)?.status).toBe('starting')

    pty.lifecycle.markClosed()
    db.close()
    expect(() => pty.readiness.setStatus(root.id, 'running')).not.toThrow()
  })

  it('ignores a late proc.onExit arriving after stopAll timed out and the DB was closed', async () => {
    vi.stubEnv('HOME', makeDir('studio-late-exit-home-'))
    const cwd = makeDir('studio-late-exit-cwd-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const root = seedRoot(db, cwd)
    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    const liveProc = fakeProc(99999993)
    stubSupervisor(pty, async () => liveProc.proc)

    await pty.start(root.id)
    expect(pty.isLive(root.id)).toBe(true)
    expect(liveProc.exitCallbacks).toHaveLength(1)

    await pty.stopAll({ graceful: true, waitMs: 5 })
    expect(db.getNode(root.id)?.status).toBe('stopped')

    pty.lifecycle.markClosed()
    db.close()
    expect(() => {
      for (const cb of liveProc.exitCallbacks) cb({ exitCode: 0 })
    }).not.toThrow()
  })

  it('captures an in-flight recruit in the shutdown snapshot and closes RPC before stopping PTYs', async () => {
    const home = makeDir('studio-s2-kernel-home-')
    const cwd = makeDir('studio-s2-kernel-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    const dbPath = join(home, 'studio.db')
    const seed = new StudioDb(dbPath)
    seedRoot(seed, cwd, 'idle')
    seed.close()

    const kernel = await bootstrapKernel({
      dbPath,
      masterToken: 'unit-master-token',
      autoRestore: false,
      cliAvailability: new CliAvailability({
        getUserPath: async () => '',
        probeExecutable: () => '/fake/cli',
      }),
    })
    const spawnGate = deferred<IPty>()
    let spawnEntered!: () => void
    const spawnEnteredPromise = new Promise<void>((r) => {
      spawnEntered = r
    })
    const lateProc = fakeProc(99999992)
    stubSupervisor(kernel.pty, () => {
      spawnEntered()
      return spawnGate.promise
    })

    const recruiting = kernel.service.recruit({
      task_id: 't-1',
      parent_id: 'n-root',
      name: 'worker-c',
      cwd,
    })
    await spawnEnteredPromise
    const workerId = kernel.db.listNodes('t-1').find((n) => n.name === 'worker-c')!.id

    const shuttingDown = kernel.shutdown()
    await expect(fetch(`${kernel.server.url}/health`)).rejects.toThrow()
    spawnGate.resolve(lateProc.proc)
    await recruiting
    await shuttingDown

    const reopened = new StudioDb(dbPath)
    dbs.push(reopened)
    expect(reopened.getRecoveryEntry(workerId)).toMatchObject({
      source: 'shutdown',
      was_status: 'starting',
      state: 'pending',
    })
  })

  it('records a PTY exit during shutdown teardown as stopped (not a red-dot crash) and keeps its recovery entry', async () => {
    const home = makeDir('studio-s2-exit-home-')
    const cwd = makeDir('studio-s2-exit-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    const dbPath = join(home, 'studio.db')
    const seed = new StudioDb(dbPath)
    seedRoot(seed, cwd, 'idle')
    seed.close()

    const kernel = await bootstrapKernel({
      dbPath,
      masterToken: 'unit-master-token',
      autoRestore: false,
      cliAvailability: new CliAvailability({
        getUserPath: async () => '',
        probeExecutable: () => '/fake/cli',
      }),
    })
    const liveProc = fakeProc(99999994)
    const stopGate = deferred<void>()
    stubSupervisor(kernel.pty, async () => liveProc.proc)
    ;(kernel.pty as unknown as { processes: { stop: () => Promise<void> } }).processes.stop = () =>
      stopGate.promise

    await kernel.pty.start('n-root')
    expect(kernel.pty.isLive('n-root')).toBe(true)

    const shuttingDown = kernel.shutdown()
    for (const cb of liveProc.exitCallbacks) cb({ exitCode: 0, signal: 1 })
    stopGate.resolve()
    await shuttingDown

    const reopened = new StudioDb(dbPath)
    dbs.push(reopened)
    expect(reopened.getNode('n-root')?.status).toBe('stopped')
    expect(reopened.getRecoveryEntry('n-root')).toMatchObject({
      source: 'shutdown',
      state: 'pending',
    })
  })
})

describe('PtyReadinessMonitor lifecycle guards', () => {
  it('ignores stale/disposed output and contains async headless write callback errors after close', () => {
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const cwd = makeDir('studio-readiness-cwd-')
    const root = seedRoot(db, cwd, 'running')
    const lifecycle = new PtyLifecycle()
    let writeCallback: (() => void) | undefined
    const liveNode = {
      nodeId: root.id,
      userStopped: false,
      disposed: false,
      status: 'running',
      lastStatusWrite: 0,
      activeOutputChars: 0,
      activeCheckTimer: null,
      quietTimer: null,
      lastUserKeyAt: 0,
      userComposing: false,
      lastResizeAt: 0,
      headless: {
        write: (_data: string, cb: () => void) => {
          writeCallback = cb
        },
      },
      capabilities: null,
    } as unknown as LiveNode
    const live: LiveNodeLookup = new Map([[root.id, liveNode]])
    const screen = {
      flushWrite: () => undefined,
      activeCheckIntervalFor: () => 50,
    } as unknown as ConstructorParameters<typeof PtyReadinessMonitor>[2]
    const monitor = new PtyReadinessMonitor(
      db,
      live,
      screen,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      lifecycle
    )
    const updateSpy = vi.spyOn(db, 'updateNode')

    monitor.noteOutput(root.id, { ...liveNode } as LiveNode, 'stale chunk')
    expect(updateSpy).not.toHaveBeenCalled()
    expect(liveNode.activeCheckTimer).toBeNull()

    monitor.evaluateScreenStatus(root.id, liveNode, 'quiet')
    expect(writeCallback).toBeTypeOf('function')
    lifecycle.markClosed()
    liveNode.disposed = true
    db.close()

    expect(() => writeCallback?.()).not.toThrow()
    expect(() => monitor.noteOutput(root.id, liveNode, 'after close')).not.toThrow()
    expect(() => monitor.setStatus(root.id, 'idle')).not.toThrow()
    expect(updateSpy).not.toHaveBeenCalled()
  })
})
