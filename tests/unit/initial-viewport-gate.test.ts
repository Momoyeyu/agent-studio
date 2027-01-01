import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CliAvailability } from '../../src/kernel/cli-availability.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { createInitialViewportGate } from '../../src/kernel/initial-viewport.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const kernels: Array<Awaited<ReturnType<typeof bootstrapKernel>>> = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const flushImmediate = () => new Promise<void>((resolve) => setImmediate(resolve))

const waitFor = async (predicate: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const fakeProc = (pid: number): IPty =>
  ({
    pid,
    cols: 120,
    rows: 32,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
  }) as unknown as IPty

const seedPendingRecovery = (dbPath: string, cwd: string) => {
  const db = new StudioDb(dbPath)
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
    status: 'stopped',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: 0,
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
  db.createNode({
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
    status: 'stopped',
    session_id: null,
    last_active_at: null,
    exit_code: 0,
  })
  const makeEntry = (node: AgentNode) => ({
    node_id: node.id,
    task_id: node.task_id,
    project_id: project.id,
    node_name: node.name,
    source: 'shutdown' as const,
    was_status: 'running' as const,
    needs_continue: true,
    had_interaction: false,
    session_id: null,
    priority: 0,
    state: 'pending' as const,
    error: null,
    captured_at: now,
    continued_at: null,
    updated_at: now,
  })
  const worker = db.getNode('n-worker')!
  db.replaceRecoveryEntries([makeEntry(root), makeEntry(worker)])
  db.close()
}

const stubSupervisor = (pty: PtyManager) => {
  let nextPid = 99998000
  const supervisor = {
    spawn: vi.fn(async (_input: { cwd: string; cols: number; rows: number }) =>
      fakeProc(++nextPid)
    ),
    killOrphan: vi.fn(),
    stop: vi.fn(async () => undefined),
  }
  ;(pty as unknown as { processes: typeof supervisor }).processes = supervisor
  return supervisor
}

describe('createInitialViewportGate', () => {
  it('resolves immediately when the first resize arrives before the timeout', async () => {
    vi.useFakeTimers()
    const gate = createInitialViewportGate(1500)
    let resolved = false
    const first = gate.wait().then(() => {
      resolved = true
    })
    const second = gate.wait()
    await vi.advanceTimersByTimeAsync(300)
    expect(resolved).toBe(false)
    gate.notifyResize()
    await Promise.all([first, second])
    expect(resolved).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await gate.wait()
  })

  it('falls back after the timeout when no renderer reports a size', async () => {
    vi.useFakeTimers()
    const gate = createInitialViewportGate(1500)
    let resolved = false
    const pending = gate.wait().then(() => {
      resolved = true
    })
    await vi.advanceTimersByTimeAsync(1499)
    expect(resolved).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(resolved).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('skips waiting when timeoutMs is zero', async () => {
    vi.useFakeTimers()
    await createInitialViewportGate(0).wait()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('cold-start auto-recovery initial viewport handshake', () => {
  const boot = async (initialViewportWaitMs: number) => {
    const home = makeDir('studio-viewport-home-')
    const cwd = makeDir('studio-viewport-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('AGENT_STUDIO_SKILL_HOME', join(home, 'skills'))
    const dbPath = join(home, 'studio.db')
    seedPendingRecovery(dbPath, cwd)
    const kernel = await bootstrapKernel({
      dbPath,
      masterToken: 'unit-master-token',
      autoRestore: true,
      initialViewportWaitMs,
      recoveryOptions: { concurrency: 2, staggerMs: 0 },
      cliAvailability: new CliAvailability({
        getUserPath: async () => '',
        probeExecutable: () => '/fake/cli',
      }),
    })
    kernels.push(kernel)
    const supervisor = stubSupervisor(kernel.pty)
    return { kernel, supervisor, dbPath }
  }

  it.each([
    'immediate',
    'waiting',
    'cancelled',
    'disabled',
  ])('handles shutdown during startup (%s)', async (mode) => {
    const { kernel, supervisor, dbPath } = await boot(10_000)
    if (mode !== 'immediate') await flushImmediate()
    const pending = kernel.db.listRecoveryEntries()
    expect(pending).toHaveLength(2)
    if (mode === 'cancelled') kernel.service.cancelRecovery()
    if (mode === 'disabled') kernel.db.updateRecoverySettings({ auto_restore_on_startup: false })
    await kernel.shutdown()
    await flushImmediate()
    const reopened = new StudioDb(dbPath, { resetActiveStatuses: true })
    try {
      expect(supervisor.spawn).not.toHaveBeenCalled()
      expect(reopened.listRecoveryEntries()).toEqual(
        mode === 'cancelled' || mode === 'disabled' ? [] : pending
      )
    } finally {
      reopened.close()
    }
  })

  it('holds auto-recovery until the renderer reports Stage size, then spawns all nodes at that size', async () => {
    const { kernel, supervisor } = await boot(10_000)
    await flushImmediate()
    await flushImmediate()
    expect(supervisor.spawn).not.toHaveBeenCalled()

    kernel.pty.resize('n-root', 227, 38)
    await waitFor(() => supervisor.spawn.mock.calls.length === 2, 8_000)

    const sizesByCwd = supervisor.spawn.mock.calls.map(([input]) => ({
      cols: input.cols,
      rows: input.rows,
    }))
    expect(sizesByCwd).toEqual([
      { cols: 227, rows: 38 },
      { cols: 227, rows: 38 },
    ])
  })

  it('does not delay manual node.start and applies the last reported size to nodes without one', async () => {
    const { kernel, supervisor } = await boot(10_000)
    await flushImmediate()
    expect(supervisor.spawn).not.toHaveBeenCalled()

    kernel.pty.resize('n-worker', 180, 40)
    await kernel.pty.start('n-root')
    expect(supervisor.spawn).toHaveBeenCalledWith(expect.objectContaining({ cols: 180, rows: 40 }))
  })

  it('respects cancelRecovery during the wait without spawning later', async () => {
    const { kernel, supervisor } = await boot(30)
    await flushImmediate()
    kernel.service.cancelRecovery()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await flushImmediate()
    expect(supervisor.spawn).not.toHaveBeenCalled()
    expect(kernel.recovery.getStatus().phase).toBe('cancelled')
  })
})
