import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_RECOVERY_SETTINGS,
  hasResumableSession,
  recoveryPriority,
  StudioDb,
} from '../../src/kernel/db.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import { shouldAutoContinueNode } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import type {
  AgentNode,
  NodeStatus,
  RecoveryEntry,
  RecoveryItemState,
  RecoverySource,
  RecoveryStatus,
} from '../../src/shared/types.ts'

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const openDb = (path = ':memory:', options: { resetActiveStatuses?: boolean } = {}): StudioDb => {
  const db = new StudioDb(path, options)
  openDbs.push(db)
  return db
}

const seedTaskWithRoot = (
  db: StudioDb,
  rootStatus: NodeStatus = 'stopped',
  overrides: Partial<AgentNode> = {}
) => {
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
    ...overrides,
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

const addWorker = (
  db: StudioDb,
  taskId: string,
  parentId: string,
  name: string,
  overrides: Partial<AgentNode> = {}
): AgentNode =>
  db.createNode({
    id: `n-${name}-${Math.random().toString(36).slice(2, 6)}`,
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
    session_id: 'sess-1',
    last_active_at: null,
    exit_code: null,
    ...overrides,
  }).node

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
    waitForNodeReadyForContinue: async (id: string) => {
      driver.calls.waitReady.push(id)
      const reason = driver.readyReasonByNode.get(id)
      return reason ? { ready: false, reason } : { ready: true }
    },
    sendRecoveryContinue: async (id: string) => {
      driver.calls.sendContinue.push(id)
      return true
    },
  } as unknown as PtyManager
  return driver
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed by the test.
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('shouldAutoContinueNode', () => {
  const base = {
    status: 'running' as NodeStatus,
    busyScreen: false,
    readyPrompt: false,
    hadInteraction: false,
    hasResumableSession: true,
  }

  it('returns true for a busy screen with a resumable session and no interaction', () => {
    expect(shouldAutoContinueNode({ ...base, busyScreen: true })).toBe(true)
    expect(shouldAutoContinueNode({ ...base, status: 'idle', busyScreen: true })).toBe(true)
    expect(shouldAutoContinueNode({ ...base, busyScreen: true, readyPrompt: true })).toBe(true)
  })

  it('returns true when status is running, prompt is not ready, and session is resumable', () => {
    expect(shouldAutoContinueNode({ ...base, status: 'running', readyPrompt: false })).toBe(true)
  })

  it('returns false for idle, ready-prompt, stopped, starting, or exited nodes without a busy screen', () => {
    expect(shouldAutoContinueNode({ ...base, status: 'idle', readyPrompt: true })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, status: 'idle', readyPrompt: false })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, status: 'running', readyPrompt: true })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, status: 'stopped', busyScreen: true })).toBe(true)
    expect(shouldAutoContinueNode({ ...base, status: 'stopped' })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, status: 'starting' })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, status: 'exited' })).toBe(false)
  })

  it('always returns false when hadInteraction=true or hasResumableSession=false', () => {
    expect(shouldAutoContinueNode({ ...base, busyScreen: true, hadInteraction: true })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, hadInteraction: true })).toBe(false)
    expect(shouldAutoContinueNode({ ...base, busyScreen: true, hasResumableSession: false })).toBe(
      false
    )
    expect(shouldAutoContinueNode({ ...base, hasResumableSession: false })).toBe(false)
  })
})

describe('hasResumableSession', () => {
  it('accepts any non-blank session_id regardless of startup_command', () => {
    expect(hasResumableSession({ session_id: 'abc-123', startup_command: null })).toBe(true)
    expect(hasResumableSession({ session_id: '  sess-1  ', startup_command: 'claude' })).toBe(true)
  })

  it('rejects blank/null session_id when startup_command has no resume flags', () => {
    expect(hasResumableSession({ session_id: '   ', startup_command: null })).toBe(false)
    expect(hasResumableSession({ session_id: null, startup_command: '' })).toBe(false)
    expect(hasResumableSession({ session_id: null, startup_command: 'claude --model opus' })).toBe(
      false
    )
    expect(
      hasResumableSession({ session_id: null, startup_command: 'codex exec "resume work"' })
    ).toBe(false)
  })

  it('detects long and short resume/conversation/session/continue flags and bare subcommands', () => {
    const resumableCommands = [
      'claude --resume 1234',
      'claude --resume=1234',
      'claude --continue',
      'claude -c',
      'claude -r abc',
      'codex resume --last',
      'codex resume 1234',
      'codex --conversation conv-1',
      'agy --session sess-9',
      'kimi -S sess-2',
      'my-cli continue',
    ]
    for (const startup_command of resumableCommands) {
      expect(hasResumableSession({ session_id: null, startup_command }), startup_command).toBe(true)
    }
  })
})

describe('StudioDb recovery persistence & crash fallback', () => {
  it('returns default recovery settings and persists partial updates across reopen', () => {
    const dir = makeTempDir('studio-rec-settings-')
    const dbPath = join(dir, 'studio.db')
    const db1 = openDb(dbPath)
    expect(db1.getRecoverySettings()).toEqual(DEFAULT_RECOVERY_SETTINGS)

    expect(db1.updateRecoverySettings({ auto_continue_interrupted: false })).toEqual({
      auto_restore_on_startup: true,
      auto_continue_interrupted: false,
    })
    db1.updateRecoverySettings({ auto_restore_on_startup: false })
    expect(db1.getRecoverySettings()).toEqual({
      auto_restore_on_startup: false,
      auto_continue_interrupted: false,
    })
    db1.close()

    const db2 = openDb(dbPath, { resetActiveStatuses: true })
    expect(db2.getRecoverySettings()).toEqual({
      auto_restore_on_startup: false,
      auto_continue_interrupted: false,
    })
    db2.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('recovery', '{broken json', Date.now())
    expect(db2.getRecoverySettings()).toEqual(DEFAULT_RECOVERY_SETTINGS)
  })

  it('persists shutdown snapshots ordered by priority and enforces at-most-once claimRecoveryContinue', () => {
    const db = openDb()
    const { project, taskId, root } = seedTaskWithRoot(db)
    const leader = addWorker(db, taskId, root.id, 'lead-worker')
    const leaf = addWorker(db, taskId, leader.id, 'leaf-idle', { status: 'idle' })

    db.replaceRecoveryEntries([
      makeRecoveryEntry(leaf, project.id, { needs_continue: false, was_status: 'idle' }),
      makeRecoveryEntry(root, project.id, { needs_continue: true }),
      makeRecoveryEntry(leader, project.id, { needs_continue: true }),
    ])

    const listed = db.listRecoveryEntries()
    expect(listed.map((e) => e.node_id)).toEqual([root.id, leader.id, leaf.id])
    expect(listed.every((e) => e.source === 'shutdown' && e.state === 'pending')).toBe(true)

    expect(db.claimRecoveryContinue(leaf.id, 1000)).toBe(true)
    expect(db.claimRecoveryContinue(leaf.id, 2000)).toBe(false)
    expect(db.getRecoveryEntry(leaf.id)).toMatchObject({
      state: 'continuing',
      continued_at: 1000,
    })
    db.updateRecoveryEntry(leaf.id, { state: 'continued' })
    expect(db.getRecoveryEntry(leaf.id)?.state).toBe('continued')
  })

  it('captures crash-fallback recovery entries for active nodes and resets statuses when resetActiveStatuses=true', () => {
    const dir = makeTempDir('studio-rec-crash-')
    const dbPath = join(dir, 'studio.db')
    const db1 = openDb(dbPath)
    const { taskId, root } = seedTaskWithRoot(db1, 'running')
    const idleWorker = addWorker(db1, taskId, root.id, 'idle-worker', {
      status: 'idle',
      session_id: 'sess-idle',
    })
    const noSessionWorker = addWorker(db1, taskId, root.id, 'no-session', {
      status: 'running',
      session_id: null,
      startup_command: 'fake-cli',
    })
    const stoppedWorker = addWorker(db1, taskId, root.id, 'stopped-worker', {
      status: 'stopped',
      session_id: 'sess-stopped',
    })
    db1.close()

    const db2 = openDb(dbPath, { resetActiveStatuses: true })
    const entries = db2.listRecoveryEntries()
    expect(entries.map((e) => e.node_id).sort()).toEqual(
      [root.id, idleWorker.id, noSessionWorker.id].sort()
    )
    const byId = new Map(entries.map((e) => [e.node_id, e]))
    expect(byId.get(root.id)).toMatchObject({
      source: 'crash',
      was_status: 'running',
      needs_continue: true,
      state: 'pending',
    })
    expect(byId.get(idleWorker.id)).toMatchObject({
      source: 'crash',
      was_status: 'idle',
      needs_continue: false,
      state: 'pending',
    })
    expect(byId.get(noSessionWorker.id)).toMatchObject({
      source: 'crash',
      was_status: 'running',
      needs_continue: false,
    })
    expect(db2.getRecoveryEntry(stoppedWorker.id)).toBeUndefined()
    for (const id of [root.id, idleWorker.id, noSessionWorker.id]) {
      expect(db2.getNode(id)?.status).toBe('stopped')
    }
  })

  it('does not overwrite pending graceful-shutdown snapshots with crash entries on reopen', () => {
    const dir = makeTempDir('studio-rec-shutdown-keep-')
    const dbPath = join(dir, 'studio.db')
    const db1 = openDb(dbPath)
    const { project, root } = seedTaskWithRoot(db1, 'running')
    db1.replaceRecoveryEntries([
      makeRecoveryEntry(root, project.id, {
        source: 'shutdown',
        needs_continue: false,
        had_interaction: true,
      }),
    ])
    db1.close()

    const db2 = openDb(dbPath, { resetActiveStatuses: true })
    expect(db2.getRecoveryEntry(root.id)).toMatchObject({
      source: 'shutdown',
      needs_continue: false,
      had_interaction: true,
    })
    expect(db2.getNode(root.id)?.status).toBe('stopped')
  })

  it('inherits continued_at within 5 minutes on consecutive crashes and preserves unresolved failed entries', () => {
    const dir = makeTempDir('studio-rec-consec-crash-')
    const dbPath = join(dir, 'studio.db')
    const now = Date.now()
    const recentTs = now - 2 * 60 * 1000
    const staleTs = now - 6 * 60 * 1000

    const db1 = openDb(dbPath)
    const { project, taskId, root } = seedTaskWithRoot(db1, 'stopped')
    const recent = addWorker(db1, taskId, root.id, 'recent-continued', {
      status: 'running',
      session_id: 'sess-recent',
    })
    const stale = addWorker(db1, taskId, root.id, 'stale-continued', {
      status: 'running',
      session_id: 'sess-stale',
    })
    const unresolvedFailed = addWorker(db1, taskId, root.id, 'unresolved-failed', {
      status: 'stopped',
      session_id: 'sess-failed',
    })
    db1.replaceRecoveryEntries([
      makeRecoveryEntry(recent, project.id, {
        source: 'crash',
        state: 'continued',
        continued_at: recentTs,
      }),
      makeRecoveryEntry(stale, project.id, {
        source: 'crash',
        state: 'continued',
        continued_at: staleTs,
      }),
      makeRecoveryEntry(unresolvedFailed, project.id, {
        state: 'failed',
        needs_continue: false,
        error: 'spawn failed previously',
      }),
    ])
    db1.close()

    const db2 = openDb(dbPath, { resetActiveStatuses: true })
    expect(db2.getRecoveryEntry(recent.id)).toMatchObject({
      source: 'crash',
      state: 'pending',
      needs_continue: false,
      continued_at: recentTs,
    })
    expect(db2.getRecoveryEntry(stale.id)).toMatchObject({
      source: 'crash',
      state: 'pending',
      needs_continue: true,
      continued_at: null,
    })
    expect(db2.getRecoveryEntry(unresolvedFailed.id)).toMatchObject({
      state: 'failed',
      error: 'spawn failed previously',
    })

    db2.replaceRecoveryEntries([makeRecoveryEntry(root, project.id, { needs_continue: false })], {
      preserveUnresolvedFailed: true,
    })
    expect(db2.getRecoveryEntry(recent.id)).toBeUndefined()
    expect(db2.getRecoveryEntry(unresolvedFailed.id)).toMatchObject({ state: 'failed' })

    db2.replaceRecoveryEntries([], { preserveUnresolvedFailed: true })
    expect(db2.listRecoveryEntries().map((e) => e.node_id)).toEqual([unresolvedFailed.id])

    db2.replaceRecoveryEntries(
      [makeRecoveryEntry(unresolvedFailed, project.id, { state: 'pending', needs_continue: true })],
      { preserveUnresolvedFailed: true }
    )
    expect(db2.getRecoveryEntry(unresolvedFailed.id)).toMatchObject({
      state: 'pending',
      needs_continue: true,
      error: null,
    })
  })

  it('cascades recovery_entries cleanup when nodes or tasks are deleted', () => {
    const db = openDb()
    const { project, taskId, root } = seedTaskWithRoot(db)
    const child = addWorker(db, taskId, root.id, 'child')
    db.replaceRecoveryEntries([
      makeRecoveryEntry(root, project.id),
      makeRecoveryEntry(child, project.id),
    ])
    expect(db.listRecoveryEntries()).toHaveLength(2)

    db.deleteNode(child.id)
    expect(db.getRecoveryEntry(child.id)).toBeUndefined()
    expect(db.getRecoveryEntry(root.id)).toBeDefined()

    db.deleteTask(taskId)
    expect(db.listRecoveryEntries()).toEqual([])
  })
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
    db.updateNode(nodes[0]!.id, { status: 'running' })
    await manager.start()
    expect(driver.calls.start).toEqual([nodes[1]!.id])
    expect(driver.calls.sendContinue).toHaveLength(2)
    expect(manager.getStatus().restored).toBe(2)
  })

  it('marks timeout/user_input/interaction readiness as restored without sending continue, and stopped as failed', async () => {
    const { db, nodes, driver, manager } = setupManager(4)
    driver.readyReasonByNode.set(nodes[0]!.id, 'user_input')
    driver.readyReasonByNode.set(nodes[1]!.id, 'interaction')
    driver.readyReasonByNode.set(nodes[2]!.id, 'timeout')
    driver.readyReasonByNode.set(nodes[3]!.id, 'stopped')
    await manager.start()
    expect(driver.calls.sendContinue).toHaveLength(0)
    expect(db.getRecoveryEntry(nodes[0]!.id)).toMatchObject({
      state: 'restored',
      continued_at: null,
    })
    expect(db.getRecoveryEntry(nodes[1]!.id)).toMatchObject({
      state: 'restored',
      continued_at: null,
    })
    expect(db.getRecoveryEntry(nodes[2]!.id)?.error).toContain('超时')
    expect(db.getRecoveryEntry(nodes[3]!.id)).toMatchObject({ state: 'failed' })
    expect(manager.getStatus().failed).toBe(1)
  })

  it('cancel() stops dequeuing pending items and retryFailed() retries only failed items', async () => {
    const { db, nodes, driver, manager } = setupManager(5, {
      concurrency: 1,
      staggerMs: 60,
      needsContinue: () => false,
    })
    driver.failStartFor.add(nodes[0]!.id)
    const running = manager.start()
    await new Promise((r) => setTimeout(r, 35))
    const cancelled = manager.cancel()
    expect(cancelled.phase).toBe('running')
    await running
    const afterCancel = manager.getStatus()
    expect(afterCancel.phase).toBe('cancelled')
    expect(afterCancel.failed).toBe(1)
    expect(
      [nodes[1], nodes[2], nodes[3], nodes[4]].map((n) => db.getRecoveryEntry(n!.id)?.state)
    ).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled'])

    driver.failStartFor.clear()
    const beforeRetryStarts = driver.calls.start.length
    manager.retryFailed()
    await manager.start()
    expect(manager.getStatus().phase).toBe('completed')
    expect(manager.getStatus().failed).toBe(0)
    expect(driver.calls.start.length).toBe(beforeRetryStarts + 1)
    expect(db.getRecoveryEntry(nodes[0]!.id)?.state).toBe('restored')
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
})
