import { afterEach, describe, expect, it, vi } from 'vitest'
import { recoveryPriority, StudioDb } from '../../src/kernel/db.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import type {
  AgentNode,
  RecoveryEntry,
  RecoveryItemState,
  RecoveryStatus,
} from '../../src/shared/types.ts'

const dbs: StudioDb[] = []
const managers: RecoveryManager[] = []

afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop()
  for (const db of dbs.splice(0)) db.close()
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const setupRecovery = (
  count: number,
  options: { concurrency?: number; staggerMs?: number; readyTimeoutMs?: number } = {}
) => {
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const now = Date.now()
  const project = db.createProject({ name: 'p', root_dir: '/tmp/recovery-contracts' })
  const rootId = 'n-root'
  const root: AgentNode = {
    id: rootId,
    task_id: 't-rec',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: '/tmp/recovery-contracts',
    status: 'stopped',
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
      id: 't-rec',
      project_id: project.id,
      name: 't',
      root_node_id: rootId,
      created_at: now,
      updated_at: now,
    },
    root,
    'auth'
  )
  const nodes = Array.from(
    { length: count },
    (_, i) =>
      db.createNode({
        id: `n-${i}`,
        task_id: 't-rec',
        parent_id: rootId,
        name: `worker-${i}`,
        role: 'worker',
        emoji: null,
        preset_id: 'claude',
        model: null,
        mode: 'default',
        startup_command: null,
        cwd: '/tmp/recovery-contracts',
        status: 'stopped',
        session_id: `sess-${i}`,
        last_active_at: null,
        exit_code: null,
      }).node
  )
  const entries: RecoveryEntry[] = nodes.map((node) => ({
    node_id: node.id,
    task_id: node.task_id,
    project_id: project.id,
    node_name: node.name,
    source: 'shutdown',
    was_status: 'running',
    needs_continue: true,
    had_interaction: false,
    session_id: node.session_id,
    priority: recoveryPriority(node, true),
    state: 'pending',
    error: null,
    captured_at: now,
    continued_at: null,
    updated_at: now,
  }))
  db.replaceRecoveryEntries(entries)

  const calls = { start: [] as string[], waitReady: [] as string[], sendContinue: [] as string[] }
  const readinessGates = new Map<string, ReturnType<typeof deferred<{ ready: true }>>>()
  const pty = {
    isLive: () => false,
    start: async (id: string) => {
      calls.start.push(id)
    },
    waitUntilReadyForRecovery: async (id: string) => {
      calls.waitReady.push(id)
      const gate = readinessGates.get(id)
      if (gate) return gate.promise
      return { ready: true }
    },
    sendRecoveryContinue: async (id: string) => {
      calls.sendContinue.push(id)
      return true
    },
  } as unknown as PtyManager

  const events: RecoveryStatus[] = []
  const manager = new RecoveryManager(db, pty, (status) => events.push(status), {
    concurrency: options.concurrency ?? 2,
    staggerMs: options.staggerMs ?? 0,
    readyTimeoutMs: options.readyTimeoutMs ?? 25000,
  })
  managers.push(manager)
  return { db, nodes, calls, readinessGates, pty, events, manager }
}

describe('RecoveryManager v0.6.3 spawn/readiness decoupling contracts', () => {
  it('does not let a 25s readiness stall block spawning subsequent queued nodes', async () => {
    const { nodes, calls, readinessGates, manager } = setupRecovery(8, {
      concurrency: 2,
      readyTimeoutMs: 25000,
    })
    for (const id of [nodes[0]?.id, nodes[1]?.id]) {
      if (id) readinessGates.set(id, deferred())
    }

    const running = manager.start()
    await vi.waitFor(() => {
      expect(calls.start).toHaveLength(8)
    })
    expect(manager.getStatus().restored).toBe(8)
    expect(manager.getStatus().phase).toBe('running')

    readinessGates.get(nodes[0]?.id ?? '')?.resolve({ ready: true })
    readinessGates.get(nodes[1]?.id ?? '')?.resolve({ ready: true })
    await running

    expect(manager.getStatus().phase).toBe('completed')
    expect(manager.getStatus().restored).toBe(8)
    expect(calls.sendContinue).toHaveLength(8)
  })

  it('spawns every node immediately even when a peer waits the full 25s readiness timeout', async () => {
    vi.useFakeTimers()
    try {
      const { db, nodes, calls, pty, manager } = setupRecovery(5, {
        concurrency: 2,
        readyTimeoutMs: 25000,
      })
      const slowId = nodes[0]?.id ?? ''
      pty.waitUntilReadyForRecovery = (async (id: string) => {
        calls.waitReady.push(id)
        if (id === slowId) {
          await new Promise((r) => setTimeout(r, 25000))
          return { ready: false as const, reason: 'timeout' as const }
        }
        return { ready: true as const }
      }) as PtyManager['waitUntilReadyForRecovery']

      const running = manager.start()
      await vi.advanceTimersByTimeAsync(50)
      expect(calls.start).toHaveLength(5)
      expect(manager.getStatus().restored).toBe(5)
      expect(calls.sendContinue).toHaveLength(4)
      expect(manager.getStatus().phase).toBe('running')

      await vi.advanceTimersByTimeAsync(25000)
      await running
      expect(manager.getStatus().phase).toBe('completed')
      expect(calls.sendContinue).not.toContain(slowId)
      expect(db.getRecoveryEntry(slowId)).toMatchObject({
        state: 'restored',
        continued_at: null,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('stop() aborts pending readiness waits promptly and never sends continue afterwards', async () => {
    const { db, nodes, calls, readinessGates, events, manager } = setupRecovery(4, {
      concurrency: 2,
      readyTimeoutMs: 25000,
    })
    for (const node of nodes) readinessGates.set(node.id, deferred())

    const running = manager.start()
    await vi.waitFor(() => {
      expect(calls.start).toHaveLength(4)
      expect(calls.waitReady.length).toBeGreaterThan(0)
    })
    const eventsBeforeStop = events.length
    manager.stop()
    await running

    for (const gate of readinessGates.values()) gate.resolve({ ready: true })
    await Promise.resolve()

    expect(calls.sendContinue).toHaveLength(0)
    expect(events.length).toBe(eventsBeforeStop)
    expect(db.listRecoveryEntries().every((e) => e.state !== 'continued')).toBe(true)
  })

  it('stop() during an in-flight sendRecoveryContinue does not mark the entry continued or broadcast', async () => {
    const { db, nodes, pty, calls, events, manager } = setupRecovery(1, { concurrency: 1 })
    const sendGate = deferred<boolean>()
    pty.sendRecoveryContinue = (async (id: string) => {
      calls.sendContinue.push(id)
      return sendGate.promise
    }) as PtyManager['sendRecoveryContinue']

    const running = manager.start()
    await vi.waitFor(() => {
      expect(calls.sendContinue).toHaveLength(1)
    })
    const broadcastsBeforeStop = events.length
    manager.stop()
    sendGate.resolve(true)
    await running

    expect(events.length).toBe(broadcastsBeforeStop)
    expect(db.getRecoveryEntry(nodes[0]?.id ?? '')?.state).toBe('continuing')
  })

  it('cancel() after readiness resolves but before claim prevents sending continue', async () => {
    const { nodes, calls, readinessGates, manager } = setupRecovery(2, { concurrency: 1 })
    for (const node of nodes) readinessGates.set(node.id, deferred())

    const running = manager.start()
    await vi.waitFor(() => {
      expect(calls.waitReady).toContain(nodes[0]?.id)
    })
    manager.cancel()
    readinessGates.get(nodes[0]?.id ?? '')?.resolve({ ready: true })
    readinessGates.get(nodes[1]?.id ?? '')?.resolve({ ready: true })
    await running

    expect(calls.sendContinue).toHaveLength(0)
    expect(manager.getStatus().phase).toBe('cancelled')
  })

  it('counts dormant entries separately from restored, skipped, and continue targets', () => {
    const { db, nodes, manager } = setupRecovery(10)
    const templates = new Map(db.listRecoveryEntries().map((entry) => [entry.node_id, entry]))
    const states: Array<{ state: RecoveryItemState; needs_continue: boolean }> = [
      { state: 'pending', needs_continue: true },
      { state: 'starting', needs_continue: false },
      { state: 'restored', needs_continue: true },
      { state: 'continuing', needs_continue: true },
      { state: 'continued', needs_continue: true },
      { state: 'skipped', needs_continue: true },
      { state: 'failed', needs_continue: true },
      { state: 'cancelled', needs_continue: false },
      { state: 'dormant', needs_continue: false },
      { state: 'dormant', needs_continue: true },
    ]
    db.replaceRecoveryEntries(
      nodes.map((node, index) => {
        const spec = states[index]
        const template = templates.get(node.id)
        if (!spec || !template) throw new Error(`missing fixture for ${index}`)
        return { ...template, ...spec }
      })
    )

    expect(manager.getStatus()).toMatchObject({
      total: 10,
      restored: 3,
      dormant: 2,
      continue_targets: 5,
      continued: 1,
      failed: 1,
      skipped: 1,
    })
  })

  it('keeps dormant entries unchanged when cancelling an active recovery run', async () => {
    const { db, nodes, calls, pty, manager } = setupRecovery(2)
    const templates = new Map(db.listRecoveryEntries().map((entry) => [entry.node_id, entry]))
    const dormantNode = nodes[0]
    const pendingNode = nodes[1]
    if (!dormantNode || !pendingNode) throw new Error('missing nodes')
    const dormantTemplate = templates.get(dormantNode.id)
    const pendingTemplate = templates.get(pendingNode.id)
    if (!dormantTemplate || !pendingTemplate) throw new Error('missing templates')
    db.replaceRecoveryEntries([
      { ...dormantTemplate, state: 'dormant', needs_continue: false, error: null },
      { ...pendingTemplate, state: 'pending', needs_continue: false },
    ])
    const startGate = deferred<void>()
    pty.start = (async (id: string) => {
      calls.start.push(id)
      await startGate.promise
    }) as PtyManager['start']

    const running = manager.start()
    await vi.waitFor(() => expect(calls.start).toEqual([pendingNode.id]))
    manager.cancel()
    startGate.resolve()
    await running

    expect(manager.getStatus()).toMatchObject({ phase: 'cancelled', dormant: 1 })
    expect(db.getRecoveryEntry(dormantNode.id)).toMatchObject({ state: 'dormant', error: null })
  })

  it('retries failed entries without touching dormant rows', async () => {
    const { db, nodes, calls, manager } = setupRecovery(2)
    const templates = new Map(db.listRecoveryEntries().map((entry) => [entry.node_id, entry]))
    const dormantNode = nodes[0]
    const failedNode = nodes[1]
    if (!dormantNode || !failedNode) throw new Error('missing nodes')
    const dormantTemplate = templates.get(dormantNode.id)
    const failedTemplate = templates.get(failedNode.id)
    if (!dormantTemplate || !failedTemplate) throw new Error('missing templates')
    db.replaceRecoveryEntries([
      { ...dormantTemplate, state: 'dormant', needs_continue: false, error: null },
      { ...failedTemplate, state: 'failed', needs_continue: false, error: 'spawn failed' },
    ])

    manager.retryFailed()
    await manager.start()

    expect(calls.start).toEqual([failedNode.id])
    expect(db.getRecoveryEntry(dormantNode.id)?.state).toBe('dormant')
    expect(db.getRecoveryEntry(failedNode.id)?.state).toBe('restored')
    expect(manager.getStatus()).toMatchObject({ dormant: 1, restored: 1, failed: 0 })
  })

  it('leaves dormant entries untouched by cancel and retryFailed, while dismiss clears them', () => {
    const { db, nodes, manager } = setupRecovery(2)
    const templates = new Map(db.listRecoveryEntries().map((entry) => [entry.node_id, entry]))
    const dormantNode = nodes[0]
    const pendingNode = nodes[1]
    if (!dormantNode || !pendingNode) throw new Error('missing nodes')
    const dormantTemplate = templates.get(dormantNode.id)
    const pendingTemplate = templates.get(pendingNode.id)
    if (!dormantTemplate || !pendingTemplate) throw new Error('missing templates')
    db.replaceRecoveryEntries([
      { ...dormantTemplate, state: 'dormant', needs_continue: false, error: null },
      { ...pendingTemplate, state: 'pending', needs_continue: false },
    ])

    const cancelled = manager.cancel()
    expect(cancelled).toMatchObject({ dormant: 1, restored: 0, skipped: 0, total: 2 })
    expect(db.getRecoveryEntry(dormantNode.id)?.state).toBe('dormant')
    expect(db.getRecoveryEntry(pendingNode.id)?.state).toBe('cancelled')

    manager.retryFailed()
    expect(db.getRecoveryEntry(dormantNode.id)?.state).toBe('dormant')
    expect(db.getRecoveryEntry(pendingNode.id)?.state).toBe('cancelled')

    const dismissed = manager.dismiss()
    expect(dismissed.phase).toBe('idle')
    expect(dismissed.total).toBe(0)
    expect(db.listRecoveryEntries()).toEqual([])
  })
})
