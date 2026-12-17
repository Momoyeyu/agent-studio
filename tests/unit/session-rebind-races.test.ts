import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const fakeProc = (pid: number) => {
  const exitCallbacks: Array<(ev: { exitCode: number; signal?: number }) => void> = []
  const proc = {
    pid,
    cols: 120,
    rows: 32,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: () => ({ dispose: () => undefined }),
    onExit: (cb: (ev: { exitCode: number; signal?: number }) => void) => {
      exitCallbacks.push(cb)
      return { dispose: () => undefined }
    },
  }
  return { proc: proc as unknown as IPty, exitCallbacks }
}

const setup = () => {
  const home = makeDir('studio-rebind-home-')
  const cwd = makeDir('studio-rebind-cwd-')
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'n-root',
    role: 'worker',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'stopped',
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
  const pty = new PtyManager(
    db,
    { onTerminal: () => undefined, onNodesChanged: () => undefined },
    () => ({})
  )
  const spawned: Array<ReturnType<typeof fakeProc>> = []
  const stopControl: { impl: () => Promise<void> } = { impl: async () => undefined }
  const supervisor = {
    spawn: vi.fn(async () => {
      const next = fakeProc(99997000 + spawned.length)
      spawned.push(next)
      return next.proc
    }),
    killOrphan: vi.fn(),
    stop: vi.fn(() => stopControl.impl()),
  }
  ;(pty as unknown as { processes: typeof supervisor }).processes = supervisor
  const service = new StudioService(db, pty, {
    nodes: () => undefined,
    projects: () => undefined,
    tasks: () => undefined,
    presets: () => undefined,
  })
  return {
    db,
    pty,
    service,
    supervisor,
    spawned,
    setStopImpl: (impl: () => Promise<void>) => {
      stopControl.impl = impl
    },
  }
}

describe('setNodeSession and graceful-stop restart races', () => {
  it('setNodeSession(restart=false) keeps a live node running on the rebound session', async () => {
    const { db, pty, service, supervisor } = setup()
    await pty.start('n-root')
    expect(pty.isLive('n-root')).toBe(true)

    await service.setNodeSession('t-1', 'n-root', 'sess-rebound', false)
    expect(supervisor.spawn).toHaveBeenCalledTimes(2)
    expect(pty.isLive('n-root')).toBe(true)
    expect(db.getNode('n-root')).toMatchObject({ session_id: 'sess-rebound' })
    expect(db.getNode('n-root')?.status).not.toBe('stopped')
    await pty.stopAll()
  })

  it('setNodeSession(restart=false) leaves a stopped node stopped', async () => {
    const { db, service, supervisor } = setup()
    await service.setNodeSession('t-1', 'n-root', 'sess-offline', false)
    expect(supervisor.spawn).not.toHaveBeenCalled()
    expect(db.getNode('n-root')).toMatchObject({ session_id: 'sess-offline', status: 'stopped' })
  })

  it('start() during an in-flight graceful stop waits for teardown then spawns the replacement PTY', async () => {
    const { db, pty, supervisor, spawned, setStopImpl } = setup()
    await pty.start('n-root')
    const firstProc = spawned[0]!
    const stopGate = deferred()
    setStopImpl(() => stopGate.promise)

    const stopping = pty.stop('n-root', { graceful: true })
    const starting = pty.start('n-root')
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    expect(supervisor.spawn).toHaveBeenCalledTimes(1)

    stopGate.resolve()
    await stopping
    await starting
    expect(supervisor.spawn).toHaveBeenCalledTimes(2)
    expect(pty.isLive('n-root')).toBe(true)

    for (const cb of firstProc.exitCallbacks) cb({ exitCode: 0, signal: 1 })
    expect(pty.isLive('n-root')).toBe(true)
    expect(db.getNode('n-root')?.status).not.toBe('stopped')
    setStopImpl(async () => undefined)
    await pty.stopAll()
  })
})
