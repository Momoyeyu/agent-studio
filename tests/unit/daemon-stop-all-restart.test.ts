import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { bootstrapKernel, isKernelMainEntry } from '../../src/kernel/index.ts'
import { PtyLifecycle } from '../../src/kernel/pty-lifecycle.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []
const cleanups: Array<() => Promise<void>> = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0)) {
    await cleanup().catch(() => undefined)
  }
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed by kernel.shutdown().
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const fakeProc = (pid: number): IPty =>
  ({
    pid,
    cols: 80,
    rows: 24,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
  }) as unknown as IPty

const stubSupervisor = (pty: PtyManager, spawnImpl: () => Promise<IPty>) => {
  const supervisor = {
    spawn: vi.fn(spawnImpl),
    killOrphan: vi.fn(),
    stop: vi.fn(async () => undefined),
  }
  ;(pty as unknown as { processes: typeof supervisor }).processes = supervisor
  return supervisor
}

const seedRoot = (db: StudioDb, cwd: string, status: AgentNode['status'] = 'stopped') => {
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

const bootDaemon = async () => {
  const home = makeDir('studio-b1-home-')
  const cwd = makeDir('studio-b1-cwd-')
  vi.stubEnv('HOME', home)
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
  const dbPath = join(home, 'studio.db')
  const seed = new StudioDb(dbPath)
  const root = seedRoot(seed, cwd)
  seed.close()

  const kernel = await bootstrapKernel({
    dbPath,
    masterToken: 'unit-master-token',
    daemonMode: true,
    autoRestore: false,
  })
  cleanups.push(() => kernel.shutdown())
  dbs.push(kernel.db)
  let nextPid = 99999000
  const supervisor = stubSupervisor(kernel.pty, async () => fakeProc(++nextPid))
  return { kernel, root, cwd, supervisor }
}

describe('DaemonController stopAllAgents vs attached daemon restart (B1)', () => {
  it('allows starting, recruiting, and stopping agents again after stopAllAgents while attached', async () => {
    const { kernel, root, cwd } = await bootDaemon()
    kernel.daemon.attach()

    await kernel.service.startNode('t-1', root.id)
    expect(kernel.pty.isLive(root.id)).toBe(true)

    const first = await kernel.daemon.stopAllAgents()
    expect(first).toEqual({ stopped: 1 })
    expect(kernel.db.getNode(root.id)?.status).toBe('stopped')
    expect(kernel.pty.isLive(root.id)).toBe(false)
    expect(kernel.daemon.status().attached).toBe(true)
    expect(kernel.pty.lifecycle.isShuttingDown).toBe(false)
    expect(kernel.pty.lifecycle.isClosed).toBe(false)

    // Regression: before the fix both calls threw "Kernel is shutting down".
    await kernel.service.startNode('t-1', root.id)
    expect(kernel.pty.isLive(root.id)).toBe(true)
    const recruited = await kernel.service.recruit({
      task_id: 't-1',
      parent_id: root.id,
      name: 'worker-after-stop',
      role: 'worker',
      cwd,
    })
    expect(kernel.pty.isLive(recruited.id)).toBe(true)

    const second = await kernel.daemon.stopAllAgents()
    expect(second).toEqual({ stopped: 2 })
    expect(kernel.pty.liveNodes.size).toBe(0)
    expect(kernel.db.getNode(recruited.id)?.status).toBe('stopped')
    expect(kernel.daemon.status().attached).toBe(true)
    await kernel.shutdown()
  })

  it('keeps the stopAll latch raised while draining, then releases it for the attached daemon', async () => {
    const { kernel, root } = await bootDaemon()
    kernel.daemon.attach()

    let releaseSpawn!: (proc: IPty) => void
    let spawnEntered!: () => void
    const entered = new Promise<void>((r) => {
      spawnEntered = r
    })
    stubSupervisor(kernel.pty, () => {
      spawnEntered()
      return new Promise<IPty>((r) => {
        releaseSpawn = r
      })
    })

    const starting = kernel.pty.start(root.id)
    await entered
    const stopping = kernel.daemon.stopAllAgents()

    expect(kernel.pty.lifecycle.isShuttingDown).toBe(true)
    await expect(kernel.pty.start(root.id)).rejects.toThrow('Kernel is shutting down')

    releaseSpawn(fakeProc(99999995))
    await Promise.all([starting, stopping])

    expect(kernel.pty.lifecycle.isShuttingDown).toBe(false)
    stubSupervisor(kernel.pty, async () => fakeProc(99999996))
    await kernel.pty.start(root.id)
    expect(kernel.pty.isLive(root.id)).toBe(true)
    await kernel.shutdown()
  })

  it('keeps rejecting starts immediately after stopAllAgents on a detached daemon about to exit', async () => {
    const { kernel, root } = await bootDaemon()
    expect(kernel.daemon.status().attached).toBe(false)

    await kernel.pty.start(root.id)
    expect(kernel.pty.isLive(root.id)).toBe(true)

    const stopped = await kernel.daemon.stopAllAgents()
    expect(stopped).toEqual({ stopped: 1 })
    expect(kernel.pty.lifecycle.isShuttingDown).toBe(true)
    // Inside the 25ms window before requestShutdown() runs, concurrent starts must be refused.
    await expect(kernel.pty.start(root.id)).rejects.toThrow('Kernel is shutting down')
    await kernel.shutdown()
  })

  it('permanently rejects new starts once the kernel has closed', async () => {
    const cwd = makeDir('studio-b1-closed-cwd-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const root = seedRoot(db, cwd, 'running')
    const lifecycle = new PtyLifecycle()

    lifecycle.beginShutdown()
    expect(lifecycle.isShuttingDown).toBe(true)
    lifecycle.endStopAll()
    expect(lifecycle.isShuttingDown).toBe(false)

    lifecycle.beginShutdown()
    lifecycle.markClosed()
    lifecycle.endStopAll()
    expect(lifecycle.isShuttingDown).toBe(true)
    expect(lifecycle.isClosed).toBe(true)
    expect(() => lifecycle.beginStart(root.id)).toThrow('Kernel is shutting down')

    const { kernel, root: bootedRoot } = await bootDaemon()
    kernel.pty.lifecycle.beginShutdown()
    await kernel.pty.stopAll({ permanent: true })
    expect(kernel.pty.lifecycle.isShuttingDown).toBe(true)
    await expect(kernel.pty.start(bootedRoot.id)).rejects.toThrow('Kernel is shutting down')
    kernel.pty.lifecycle.markClosed()
    expect(kernel.pty.lifecycle.isClosed).toBe(true)
    await expect(kernel.pty.start(bootedRoot.id)).rejects.toThrow('Kernel is shutting down')
    await kernel.shutdown()
  })
})

describe('isKernelMainEntry', () => {
  it('matches a symlinked entry path such as macOS /tmp against the real module URL', () => {
    const realDir = makeDir('studio-entry-real-')
    const realFile = join(realDir, 'index.js')
    writeFileSync(realFile, '')

    if (process.platform !== 'win32') {
      const linkRoot = makeDir('studio-entry-link-')
      const linkDir = join(dirname(linkRoot), `${linkRoot.split('/').pop()}-sym`)
      dirs.push(linkDir)
      symlinkSync(realDir, linkDir, 'dir')
      expect(isKernelMainEntry(join(linkDir, 'index.js'), pathToFileURL(realFile).href)).toBe(true)
    }

    // macOS exposes /tmp as a symlink to /private/tmp.
    const tmpReal = realpathSync(tmpdir())
    if (tmpReal !== tmpdir()) {
      const underTmp = join(tmpdir(), 'agent-studio-kernel', 'index.js')
      const resolvedUnderTmp = join(tmpReal, 'agent-studio-kernel', 'index.js')
      mkdirSync(dirname(resolvedUnderTmp), { recursive: true })
      writeFileSync(resolvedUnderTmp, '')
      dirs.push(dirname(resolvedUnderTmp))
      expect(isKernelMainEntry(underTmp, pathToFileURL(resolvedUnderTmp).href)).toBe(true)
    }
  })

  it('falls back to lexical resolution for missing files and rejects other entry points', () => {
    const missing = join(makeDir('studio-entry-missing-'), 'index.js')
    expect(isKernelMainEntry(missing, pathToFileURL(missing).href)).toBe(true)
    expect(isKernelMainEntry(join(dirname(missing), 'other.js'), pathToFileURL(missing).href)).toBe(
      false
    )
    expect(isKernelMainEntry(undefined, pathToFileURL(missing).href)).toBe(false)
  })
})
