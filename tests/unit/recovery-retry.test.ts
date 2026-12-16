import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recoveryPriority, StudioDb } from '../../src/kernel/db.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import { isAbnormalExitStatus } from '../../src/shared/node-status.ts'
import type { AgentNode, NodeStatus, RecoveryEntry } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const trackDb = (db: StudioDb): StudioDb => {
  dbs.push(db)
  return db
}

const seedRoot = (db: StudioDb, status: NodeStatus = 'stopped') => {
  const cwd = '/tmp/recovery-retry-project'
  const project = db.createProject({ name: 'retry', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-retry-root',
    task_id: 't-retry',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status,
    session_id: 'sess-retry',
    sort_order: 0,
    unread_count: 0,
    last_active_at: now,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: 't-retry',
      project_id: project.id,
      name: 'retry-task',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'token'
  )
  return { project, root }
}

const makeEntry = (
  node: AgentNode,
  projectId: string,
  overrides: Partial<RecoveryEntry> = {}
): RecoveryEntry => {
  const now = Date.now()
  const needsContinue = overrides.needs_continue ?? true
  return {
    node_id: node.id,
    task_id: node.task_id,
    project_id: projectId,
    node_name: node.name,
    source: 'shutdown',
    was_status: 'running',
    needs_continue: needsContinue,
    had_interaction: false,
    session_id: node.session_id,
    priority: recoveryPriority(node, needsContinue),
    state: 'pending',
    error: null,
    captured_at: now,
    continued_at: null,
    updated_at: now,
    ...overrides,
  }
}

interface FakeDriver {
  pty: PtyManager
  calls: { start: number; waitReady: number; sendContinue: number; waitExit: number }
  startFailuresRemaining: number
  readyStopsRemaining: number
  earlyExitsRemaining: number
  exitCode: number
  live: boolean
  stopping: boolean
}

const makeDriver = (db: StudioDb, nodeId: string): FakeDriver => {
  const driver: FakeDriver = {
    calls: { start: 0, waitReady: 0, sendContinue: 0, waitExit: 0 },
    startFailuresRemaining: 0,
    readyStopsRemaining: 0,
    earlyExitsRemaining: 0,
    exitCode: 1,
    live: false,
    stopping: false,
    pty: null as unknown as PtyManager,
  }
  driver.pty = {
    isLive: () => driver.live,
    isStopping: () => driver.stopping,
    start: async () => {
      driver.calls.start += 1
      if (driver.startFailuresRemaining > 0) {
        driver.startFailuresRemaining -= 1
        db.updateNode(nodeId, { status: 'exited', exit_code: -1 })
        throw new Error('transient spawn failure')
      }
      driver.live = true
      db.updateNode(nodeId, { status: 'starting', exit_code: null })
    },
    waitUntilReadyForRecovery: async () => {
      driver.calls.waitReady += 1
      if (driver.readyStopsRemaining > 0) {
        driver.readyStopsRemaining -= 1
        driver.live = false
        db.updateNode(nodeId, { status: 'exited', exit_code: driver.exitCode })
        return { ready: false, reason: 'stopped', incarnation: 1 }
      }
      return { ready: true, incarnation: 1 }
    },
    sendRecoveryContinue: async () => {
      driver.calls.sendContinue += 1
      return true
    },
    waitForProcessExit: async (_id: string, timeoutMs: number) => {
      driver.calls.waitExit += 1
      if (driver.earlyExitsRemaining > 0) {
        driver.earlyExitsRemaining -= 1
        driver.live = false
        db.updateNode(nodeId, { status: 'exited', exit_code: driver.exitCode })
        return 'exited'
      }
      await new Promise((r) => setTimeout(r, timeoutMs))
      return 'survived'
    },
  } as unknown as PtyManager
  return driver
}

const setup = (options: { needsContinue?: boolean; state?: RecoveryEntry['state'] } = {}) => {
  const db = trackDb(new StudioDb(':memory:'))
  const { project, root } = seedRoot(db)
  db.replaceRecoveryEntries([
    makeEntry(root, project.id, {
      needs_continue: options.needsContinue ?? true,
      state: options.state ?? 'pending',
    }),
  ])
  const driver = makeDriver(db, root.id)
  const manager = new RecoveryManager(db, driver.pty, () => undefined, {
    concurrency: 1,
    staggerMs: 0,
    retryDelayMs: 100,
    survivalGraceMs: 500,
  })
  return { db, root, driver, manager }
}

describe('RecoveryManager bounded retry and failed-entry requeue', () => {
  it('re-queues a previous boot failed entry on automatic startup restore', async () => {
    vi.useFakeTimers()
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-requeue-')))
    dirs.push(dir)
    const dbPath = join(dir, 'studio.db')

    const db1 = new StudioDb(dbPath, { resetActiveStatuses: true })
    const { project, root } = seedRoot(db1, 'stopped')
    db1.replaceRecoveryEntries([makeEntry(root, project.id)])
    const driver1 = makeDriver(db1, root.id)
    driver1.startFailuresRemaining = 2
    const manager1 = new RecoveryManager(db1, driver1.pty, () => undefined, {
      concurrency: 1,
      staggerMs: 0,
      retryDelayMs: 50,
    })
    const run1 = manager1.start({ auto: true })
    await vi.advanceTimersByTimeAsync(1000)
    await run1
    expect(db1.getRecoveryEntry(root.id)?.state).toBe('failed')
    expect(driver1.calls.start).toBe(2)

    // Clean shutdown preserves unresolved failed entries; the node was not live at shutdown.
    db1.replaceRecoveryEntries([], { preserveUnresolvedFailed: true })
    db1.close()

    const db2 = trackDb(new StudioDb(dbPath, { resetActiveStatuses: true }))
    expect(db2.hasPendingRecoveryEntries()).toBe(false)
    expect(db2.getRecoveryEntry(root.id)?.state).toBe('failed')

    const driver2 = makeDriver(db2, root.id)
    const manager2 = new RecoveryManager(db2, driver2.pty, () => undefined, {
      concurrency: 1,
      staggerMs: 0,
      retryDelayMs: 50,
    })
    const run2 = manager2.start({ auto: true })
    await vi.advanceTimersByTimeAsync(500)
    await run2
    expect(driver2.calls.start).toBe(1)
    expect(db2.getRecoveryEntry(root.id)?.state).toBe('continued')
  })

  it('does not re-queue a leftover failed entry after the user manually stopped the node', async () => {
    const { db, root, driver, manager } = setup({ state: 'failed' })
    db.updateNode(root.id, { status: 'stopped', exit_code: null })
    await manager.start({ auto: true })
    expect(driver.calls.start).toBe(0)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('failed')
    expect(db.hasPendingRecoveryEntries()).toBe(false)
  })

  it('does not re-queue a leftover failed entry after the node exited cleanly', async () => {
    for (const exitCode of [0, 143]) {
      const { db, root, driver, manager } = setup({ state: 'failed' })
      db.updateNode(root.id, { status: 'exited', exit_code: exitCode })
      await manager.start({ auto: true })
      expect(driver.calls.start).toBe(0)
      expect(db.getRecoveryEntry(root.id)?.state).toBe('failed')
      expect(db.hasPendingRecoveryEntries()).toBe(false)
    }
  })

  it('retries a transient pty.start failure once and restores', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup()
    driver.startFailuresRemaining = 1
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(500)
    await run
    expect(driver.calls.start).toBe(2)
    expect(driver.calls.sendContinue).toBe(1)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('continued')
  })

  it('marks failed after two spawn failures without looping forever', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup()
    driver.startFailuresRemaining = 5
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(2000)
    await run
    expect(driver.calls.start).toBe(2)
    expect(db.getRecoveryEntry(root.id)).toMatchObject({
      state: 'failed',
      error: 'transient spawn failure',
    })
    const node = db.getNode(root.id)
    expect(node?.exit_code).toBe(-1)
    expect(isAbnormalExitStatus(node?.status, node?.exit_code)).toBe(true)
  })

  it('restarts once when an auto-continue target stops during readiness, then continues', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup()
    driver.readyStopsRemaining = 1
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(1000)
    await run
    expect(driver.calls.start).toBe(2)
    expect(driver.calls.waitReady).toBe(2)
    expect(driver.calls.sendContinue).toBe(1)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('continued')
  })

  it('marks failed when an auto-continue target exits again after the single retry', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup()
    driver.readyStopsRemaining = 5
    driver.exitCode = 137
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(2000)
    await run
    expect(driver.calls.start).toBe(2)
    expect(driver.calls.waitReady).toBe(2)
    expect(driver.calls.sendContinue).toBe(0)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('failed')
    const node = db.getNode(root.id)
    expect(node).toMatchObject({ status: 'exited', exit_code: 137 })
    expect(isAbnormalExitStatus(node?.status, node?.exit_code)).toBe(true)
  })

  it('watches non-continue nodes for immediate post-spawn exit and retries once', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup({ needsContinue: false })
    driver.earlyExitsRemaining = 1
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(2000)
    await run
    expect(driver.calls.start).toBe(2)
    expect(driver.calls.waitExit).toBe(2)
    expect(driver.calls.waitReady).toBe(0)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('restored')
  })

  it('marks failed when a non-continue node exits immediately twice', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup({ needsContinue: false })
    driver.earlyExitsRemaining = 5
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(2000)
    await run
    expect(driver.calls.start).toBe(2)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('failed')
    expect(db.getNode(root.id)).toMatchObject({ status: 'exited', exit_code: 1 })
  })

  it('does not restart a node the user stopped while recovery was waiting', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup()
    driver.pty.waitUntilReadyForRecovery = (async () => {
      driver.live = false
      db.updateNode(root.id, { status: 'stopped' })
      return { ready: false, reason: 'stopped', incarnation: 1 }
    }) as PtyManager['waitUntilReadyForRecovery']
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(1000)
    await run
    expect(driver.calls.start).toBe(1)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('failed')
    expect(db.getNode(root.id)?.status).toBe('stopped')
  })

  it('aborts a pending retry backoff immediately when cancelled', async () => {
    vi.useFakeTimers()
    const { db, root, driver, manager } = setup()
    driver.startFailuresRemaining = 1
    const run = manager.start({ auto: true })
    await vi.advanceTimersByTimeAsync(10)
    expect(driver.calls.start).toBe(1)
    manager.cancel()
    await run
    expect(driver.calls.start).toBe(1)
    expect(db.getRecoveryEntry(root.id)?.state).toBe('failed')
    expect(manager.getStatus().phase).toBe('cancelled')
  })
})
