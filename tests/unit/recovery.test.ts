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
import { shouldAutoContinueNode } from '../../src/kernel/pty-manager.ts'
import type { AgentNode, NodeStatus, RecoveryEntry } from '../../src/shared/types.ts'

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
      auto_sleep_idle_minutes: 10,
    })
    db1.updateRecoverySettings({ auto_restore_on_startup: false, auto_sleep_idle_minutes: 15 })
    expect(db1.getRecoverySettings()).toEqual({
      auto_restore_on_startup: false,
      auto_continue_interrupted: false,
      auto_sleep_idle_minutes: 15,
    })
    db1.updateRecoverySettings({ auto_sleep_idle_minutes: 0 })
    expect(db1.getRecoverySettings()).toMatchObject({ auto_sleep_idle_minutes: 0 })
    db1.close()

    const db2 = openDb(dbPath, { resetActiveStatuses: true })
    expect(db2.getRecoverySettings()).toEqual({
      auto_restore_on_startup: false,
      auto_continue_interrupted: false,
      auto_sleep_idle_minutes: 0,
    })
    db2.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        'recovery',
        JSON.stringify({ auto_restore_on_startup: true, quit_behavior: 'keep_running' }),
        Date.now()
      )
    expect(db2.getRecoverySettings()).toEqual({
      auto_restore_on_startup: true,
      auto_continue_interrupted: true,
      auto_sleep_idle_minutes: 10,
    })
    expect(db2.updateRecoverySettings({ auto_continue_interrupted: false })).toEqual({
      auto_restore_on_startup: true,
      auto_continue_interrupted: false,
      auto_sleep_idle_minutes: 10,
    })
    db2.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('recovery', '{broken json', Date.now())
    expect(db2.getRecoverySettings()).toEqual(DEFAULT_RECOVERY_SETTINGS)
    db2.db.prepare("UPDATE app_settings SET value = 'null' WHERE key = 'recovery'").run()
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

  it('clears dormant entries on dismiss while keeping pending, starting, and continuing rows', () => {
    const db = openDb()
    const { project, taskId, root } = seedTaskWithRoot(db)
    const states = [
      'pending',
      'starting',
      'restored',
      'continuing',
      'continued',
      'skipped',
      'failed',
      'cancelled',
      'dormant',
    ] as const
    const nodes = states.map((state) => addWorker(db, taskId, root.id, `state-${state}`))
    db.replaceRecoveryEntries(
      states.map((state, index) => {
        const node = nodes[index]
        if (!node) throw new Error(`missing node for ${state}`)
        return makeRecoveryEntry(node, project.id, { state, needs_continue: false })
      })
    )
    db.clearFinishedRecoveryEntries()
    expect(
      db
        .listRecoveryEntries()
        .map((entry) => entry.state)
        .sort()
    ).toEqual(['continuing', 'pending', 'starting'])
  })

  it('replaces dormant entries with the next snapshot while preserving unresolved failed entries', () => {
    const db = openDb()
    const { project, taskId, root } = seedTaskWithRoot(db)
    const dormantWorker = addWorker(db, taskId, root.id, 'dormant-worker')
    const failedWorker = addWorker(db, taskId, root.id, 'failed-worker')
    db.replaceRecoveryEntries([
      makeRecoveryEntry(dormantWorker, project.id, { state: 'dormant', needs_continue: false }),
      makeRecoveryEntry(failedWorker, project.id, { state: 'failed', error: 'spawn failed' }),
    ])

    db.replaceRecoveryEntries([], { preserveUnresolvedFailed: true })
    expect(db.listRecoveryEntries().map((entry) => entry.node_id)).toEqual([failedWorker.id])

    db.replaceRecoveryEntries(
      [makeRecoveryEntry(dormantWorker, project.id, { state: 'pending', needs_continue: false })],
      { preserveUnresolvedFailed: true }
    )
    expect(db.getRecoveryEntry(dormantWorker.id)).toMatchObject({ state: 'pending' })
    expect(db.getRecoveryEntry(failedWorker.id)).toMatchObject({ state: 'failed' })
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
