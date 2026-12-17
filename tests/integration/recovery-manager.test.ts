import { afterEach, describe, expect, it, vi } from 'vitest'
import { recoveryPriority, StudioDb } from '../../src/kernel/db.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import type {
  AgentNode,
  NodeStatus,
  RecoveryEntry,
  RecoveryItemState,
  RecoverySource,
  RecoveryStatus,
} from '../../src/shared/types.ts'

interface FakePtyDriver {
  pty: PtyManager
  calls: {
    start: string[]
    waitReady: string[]
    sendContinue: string[]
  }
  maxConcurrentStarts: number
  readyReasonByNode: Map<
    string,
    'stopped' | 'interaction' | 'user_input' | 'already_busy' | 'timeout'
  >
  startDelayMs: number
  failStartFor: Set<string>
}

const makeFakePty = (liveIds = new Set<string>()): FakePtyDriver => {
  const driver: FakePtyDriver = {
    calls: { start: [], waitReady: [], sendContinue: [] },
    maxConcurrentStarts: 0,
    readyReasonByNode: new Map(),
    startDelayMs: 20,
    failStartFor: new Set(),
    pty: null as unknown as PtyManager,
  }
  let activeStarts = 0
  driver.pty = {
    isLive: (id: string) => liveIds.has(id),
    isStopping: () => false,
    waitForProcessExit: async () => 'survived',
    start: async (id: string) => {
      activeStarts += 1
      driver.maxConcurrentStarts = Math.max(driver.maxConcurrentStarts, activeStarts)
      driver.calls.start.push(id)
      try {
        await new Promise((r) => setTimeout(r, driver.startDelayMs))
        if (driver.failStartFor.has(id)) throw new Error(`spawn failed for ${id}`)
        liveIds.add(id)
      } finally {
        activeStarts -= 1
      }
    },
    waitUntilReadyForRecovery: async (id: string) => {
      driver.calls.waitReady.push(id)
      const reason = driver.readyReasonByNode.get(id)
      if (reason === 'stopped') liveIds.delete(id)
      return reason ? { ready: false, reason } : { ready: true }
    },
    sendRecoveryContinue: async (id: string) => {
      driver.calls.sendContinue.push(id)
      return true
    },
  } as unknown as PtyManager
  return driver
}

const openDbs: StudioDb[] = []

const openDb = (): StudioDb => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  return db
}

const seedTaskWithRoot = (db: StudioDb, rootStatus: NodeStatus = 'stopped') => {
  const now = Date.now()
  const project = db.createProject({ name: 'recovery-project', root_dir: '/tmp/recovery-project' })
  const taskId = `task-${Math.random().toString(36).slice(2, 10)}`
  const rootId = `n-root-${Math.random().toString(36).slice(2, 8)}`
  const root: AgentNode = {
    id: rootId,
    task_id: taskId,
    parent_id: null,
    name: 'boss',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: '/tmp/recovery-project',
    status: rootStatus,
    session_id: 'sess-root',
    sort_order: 0,
    unread_count: 0,
    last_active_at: now,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: taskId,
      project_id: project.id,
      name: 'recovery-task',
      root_node_id: rootId,
      created_at: now,
      updated_at: now,
    },
    root,
    'root-auth-token'
  )
  return { project, taskId, root }
}

let workerSeq = 0
const addWorker = (db: StudioDb, taskId: string, parentId: string, name: string): AgentNode => {
  const suffix = `${name}-${++workerSeq}`
  return db.createNode({
    id: `n-${suffix}`,
    task_id: taskId,
    parent_id: parentId,
    name,
    role: 'worker',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: '/tmp/recovery-project',
    status: 'stopped',
    session_id: `sess-${suffix}`,
    last_active_at: null,
    exit_code: null,
  }).node
}

const makeRecoveryEntry = (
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

const nodeId = (nodes: AgentNode[], index: number): string => {
  const node = nodes[index]
  if (!node) throw new Error(`Expected node at index ${index}`)
  return node.id
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
})

describe('RecoveryManager', () => {
  const setupManager = (
    nodeCount: number,
    options: {
      needsContinue?: (index: number) => boolean
      source?: RecoverySource
      state?: RecoveryItemState
      concurrency?: number
      staggerMs?: number
      readyTimeoutMs?: number
    } = {}
  ) => {
    const db = openDb()
    const { project, taskId, root } = seedTaskWithRoot(db)
    const nodes = Array.from({ length: nodeCount }, (_, i) =>
      addWorker(db, taskId, root.id, `worker-${i}`)
    )
    db.replaceRecoveryEntries(
      nodes.map((node, i) =>
        makeRecoveryEntry(node, project.id, {
          needs_continue: options.needsContinue?.(i) ?? true,
          source: options.source ?? 'shutdown',
          state: options.state ?? 'pending',
        })
      )
    )
    const driver = makeFakePty()
    const events: RecoveryStatus[] = []
    const manager = new RecoveryManager(db, driver.pty, (status) => events.push(status), {
      concurrency: options.concurrency ?? 2,
      staggerMs: options.staggerMs ?? 5,
      readyTimeoutMs: options.readyTimeoutMs ?? 2000,
    })
    return { db, project, nodes, driver, events, manager }
  }

  it('enforces concurrency limit and continues only eligible busy targets', async () => {
    const { db, nodes, driver, manager } = setupManager(6, {
      concurrency: 2,
      needsContinue: (i) => i % 2 === 0,
    })
    await manager.start()
    const status = manager.getStatus()
    expect(status.phase).toBe('completed')
    expect(status.total).toBe(6)
    expect(status.restored).toBe(6)
    expect(status.continue_targets).toBe(3)
    expect(status.continued).toBe(3)
    expect(driver.maxConcurrentStarts).toBeLessThanOrEqual(2)
    expect(driver.calls.start).toHaveLength(6)
    expect(driver.calls.sendContinue.sort()).toEqual(
      [nodes[0]?.id, nodes[2]?.id, nodes[4]?.id].sort()
    )
    for (const node of nodes) {
      expect(db.getRecoveryEntry(node.id)?.state).toBe(
        driver.calls.sendContinue.includes(node.id) ? 'continued' : 'restored'
      )
    }
  })

  it('never sends continue twice when start() is invoked concurrently or repeated', async () => {
    const { driver, manager } = setupManager(3)
    await Promise.all([manager.start(), manager.start(), manager.start()])
    await manager.start()
    expect(driver.calls.sendContinue).toHaveLength(3)
    expect(driver.calls.start).toHaveLength(3)
    expect(manager.getStatus().continued).toBe(3)
  })

  it('skips auto-restore and marks pending entries skipped when auto_restore_on_startup=false', async () => {
    const { db, driver, manager } = setupManager(2)
    db.updateRecoverySettings({ auto_restore_on_startup: false })
    await manager.start()
    const status = manager.getStatus()
    expect(status.phase).toBe('completed')
    expect(status.skipped).toBe(2)
    expect(status.restored).toBe(0)
    expect(driver.calls.start).toHaveLength(0)
    expect(driver.calls.sendContinue).toHaveLength(0)
  })

  it('restores processes but sends zero continue when auto_continue_interrupted=false', async () => {
    const { db, driver, manager } = setupManager(3)
    db.updateRecoverySettings({ auto_continue_interrupted: false })
    await manager.start()
    const status = manager.getStatus()
    expect(status.phase).toBe('completed')
    expect(status.restored).toBe(3)
    expect(status.continued).toBe(0)
    expect(driver.calls.start).toHaveLength(3)
    expect(driver.calls.sendContinue).toHaveLength(0)
    expect(driver.calls.waitReady).toHaveLength(0)
  })

  it('does not re-start nodes that are already live or running, while still continuing them once', async () => {
    const { db, nodes, driver, manager } = setupManager(2)
    db.updateNode(nodeId(nodes, 0), { status: 'running' })
    await manager.start()
    expect(driver.calls.start).toEqual([nodeId(nodes, 1)])
    expect(driver.calls.sendContinue).toHaveLength(2)
    expect(manager.getStatus().restored).toBe(2)
  })

  it('marks timeout/user_input/interaction readiness as restored without sending continue, and stopped as failed', async () => {
    const { db, nodes, driver, manager } = setupManager(4)
    driver.readyReasonByNode.set(nodeId(nodes, 0), 'user_input')
    driver.readyReasonByNode.set(nodeId(nodes, 1), 'interaction')
    driver.readyReasonByNode.set(nodeId(nodes, 2), 'timeout')
    driver.readyReasonByNode.set(nodeId(nodes, 3), 'stopped')
    await manager.start()
    expect(driver.calls.sendContinue).toHaveLength(0)
    expect(db.getRecoveryEntry(nodeId(nodes, 0))).toMatchObject({
      state: 'restored',
      continued_at: null,
    })
    expect(db.getRecoveryEntry(nodeId(nodes, 1))).toMatchObject({
      state: 'restored',
      continued_at: null,
    })
    expect(db.getRecoveryEntry(nodeId(nodes, 2))?.error).toContain('超时')
    expect(db.getRecoveryEntry(nodeId(nodes, 3))).toMatchObject({ state: 'failed' })
    expect(manager.getStatus().failed).toBe(1)
  })

  it('cancel() stops dequeuing pending items and retryFailed() retries only failed items', async () => {
    const { db, nodes, driver, manager } = setupManager(5, {
      concurrency: 1,
      staggerMs: 60,
      needsContinue: () => false,
    })
    driver.failStartFor.add(nodeId(nodes, 0))
    const running = manager.start()
    await new Promise((r) => setTimeout(r, 35))
    const cancelled = manager.cancel()
    expect(cancelled.phase).toBe('running')
    await running
    const afterCancel = manager.getStatus()
    expect(afterCancel.phase).toBe('cancelled')
    expect(afterCancel.failed).toBe(1)
    expect([1, 2, 3, 4].map((i) => db.getRecoveryEntry(nodeId(nodes, i))?.state)).toEqual([
      'cancelled',
      'cancelled',
      'cancelled',
      'cancelled',
    ])

    driver.failStartFor.clear()
    const beforeRetryStarts = driver.calls.start.length
    manager.retryFailed()
    await manager.start()
    expect(manager.getStatus().phase).toBe('completed')
    expect(manager.getStatus().failed).toBe(0)
    expect(driver.calls.start.length).toBe(beforeRetryStarts + 1)
    expect(db.getRecoveryEntry(nodeId(nodes, 0))?.state).toBe('restored')
  })

  it('dismiss() clears finished entries and resets status to idle', async () => {
    const { db, manager } = setupManager(2, { needsContinue: () => false })
    await manager.start()
    expect(manager.getStatus().phase).toBe('completed')
    const dismissed = manager.dismiss()
    expect(dismissed.phase).toBe('idle')
    expect(dismissed.total).toBe(0)
    expect(db.listRecoveryEntries()).toEqual([])
  })

  it('does not let automatic start({ auto: true }) overwrite an early cancel()', async () => {
    const { db, driver, manager } = setupManager(3)
    const cancelled = manager.cancel()
    expect(cancelled.phase).toBe('cancelled')

    await manager.start({ auto: true })
    await manager.start({ auto: true })
    await manager.start()
    expect(manager.getStatus().phase).toBe('cancelled')
    expect(db.listRecoveryEntries().every((e) => e.state === 'cancelled')).toBe(true)
    expect(driver.calls.start).toHaveLength(0)
    expect(driver.calls.sendContinue).toHaveLength(0)
  })

  it('stop() disposes the manager and prevents any further state broadcasts', async () => {
    const { db, driver, events, manager } = setupManager(3)
    manager.stop()
    await manager.start()
    expect(driver.calls.start).toHaveLength(0)
    expect(events).toHaveLength(0)
    expect(db.listRecoveryEntries().every((e) => e.state === 'pending')).toBe(true)
  })

  it('spawns the whole wave without waiting on readiness, then delivers continues in background', async () => {
    const { nodes, driver, manager } = setupManager(4, { concurrency: 2, staggerMs: 0 })
    let releaseReady!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseReady = resolve
    })
    driver.pty.waitUntilReadyForRecovery = (async (id: string) => {
      driver.calls.waitReady.push(id)
      await gate
      return { ready: true }
    }) as PtyManager['waitUntilReadyForRecovery']

    const running = manager.start()
    await vi.waitFor(() => {
      expect(driver.calls.start).toHaveLength(4)
      expect(manager.getStatus().restored).toBe(4)
    })
    expect(manager.getStatus().phase).toBe('running')
    expect(driver.calls.sendContinue).toHaveLength(0)

    releaseReady()
    await running
    expect(manager.getStatus().phase).toBe('completed')
    expect(manager.getStatus().continued).toBe(4)
    expect(driver.calls.sendContinue.sort()).toEqual(nodes.map((n) => n.id).sort())
  })

  it('cancel() aborts pending background readiness waits without sending continue', async () => {
    const { driver, manager } = setupManager(3, { concurrency: 2, staggerMs: 0 })
    driver.pty.waitUntilReadyForRecovery = (() =>
      new Promise(() => undefined)) as unknown as PtyManager['waitUntilReadyForRecovery']

    const running = manager.start()
    await vi.waitFor(() => {
      expect(driver.calls.start).toHaveLength(3)
    })
    manager.cancel()
    await running
    expect(manager.getStatus().phase).toBe('cancelled')
    expect(driver.calls.sendContinue).toHaveLength(0)
  })
})
