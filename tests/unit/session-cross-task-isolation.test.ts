import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import type { AgentNode, NodeStatus, ResolvedLaunch } from '../../src/shared/types.ts'

// Synthetic UUIDs only: reproduces the three cross-task / cross-project session misbinding waves
// from the CUA forensic report without embedding any real transcript ids.
const S_VOXT = '11111111-1111-4111-8111-111111111111'
const S_CUA_TRUE = '22222222-2222-4222-8222-222222222222'
const S_RELEASE = '33333333-3333-4333-8333-333333333333'
const S_WAVE2 = '44444444-4444-4444-8444-444444444444'
const S_LOST = '55555555-5555-4555-8555-555555555555'
const S_UNMATERIALIZED = '66666666-6666-4666-8666-666666666666'

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const makeDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const pty of managers.splice(0)) {
    pty.lifecycle.beginShutdown()
    await pty.stopAll({ graceful: false, permanent: true })
  }
  for (const db of dbs.splice(0)) {
    if (db.db.isOpen) db.close()
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

const makeNode = (
  id: string,
  taskId: string,
  cwd: string,
  overrides: Partial<AgentNode> = {}
): AgentNode => ({
  id,
  task_id: taskId,
  parent_id: null,
  name: id,
  role: 'leader',
  emoji: null,
  preset_id: 'claude-isolated',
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
  created_at: Date.now(),
  updated_at: Date.now(),
  ...overrides,
})

const setupHarness = (dbPath = ':memory:') => {
  const home = makeDir('studio-cua-home-')
  const cwd = makeDir('studio-cua-research-')
  const transcriptDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(transcriptDir, { recursive: true })
  const db = new StudioDb(dbPath)
  dbs.push(db)
  db.upsertPreset({
    id: 'claude-isolated',
    base_preset_id: 'claude',
    display_name: 'Claude Isolated',
    command: 'claude',
    env: { HOME: home },
  })
  const projectIds = new Map<string, string>()

  const writeTranscript = (sessionId: string, prompt: string, mtimeOffsetMs = 0): string => {
    const file = join(transcriptDir, `${sessionId}.jsonl`)
    writeFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        cwd,
        sessionId,
        uuid: `${sessionId.slice(0, 8)}-0000-4000-8000-0000000000aa`,
        parentUuid: null,
        message: { role: 'user', content: prompt },
      })}\n`
    )
    if (mtimeOffsetMs !== 0) {
      const at = (Date.now() + mtimeOffsetMs) / 1000
      utimesSync(file, at, at)
    }
    return file
  }

  const addProjectTask = (
    projectKey: string,
    taskId: string,
    rootId: string,
    nodeCwd: string,
    overrides: Partial<AgentNode> = {}
  ) => {
    const projectId =
      projectIds.get(projectKey) ?? db.createProject({ name: projectKey, root_dir: cwd }).id
    projectIds.set(projectKey, projectId)
    db.insertTaskWithRoot(
      {
        id: taskId,
        project_id: projectId,
        name: taskId,
        root_node_id: rootId,
        created_at: Date.now(),
        updated_at: Date.now(),
      },
      makeNode(rootId, taskId, nodeCwd, overrides),
      `auth-${rootId}`
    )
    return projectId
  }

  const makePty = (targetDb = db) => {
    const notices: string[] = []
    const pty = new PtyManager(
      targetDb,
      {
        onTerminal: (_nodeId, data) => {
          notices.push(data)
        },
        onNodesChanged: () => undefined,
      },
      (node) => ({ AGENT_STUDIO_NODE_ID: node.id })
    )
    managers.push(pty)
    const spawned = new Map<string, ResolvedLaunch>()
    const supervisor = {
      spawn: vi.fn(
        async ({ launch, env }: { launch: ResolvedLaunch; env: Record<string, string> }) => {
          const nodeId = env.AGENT_STUDIO_NODE_ID ?? ''
          spawned.set(nodeId, launch)
          return {
            pid: 920000 + spawned.size,
            cols: 120,
            rows: 32,
            write: vi.fn(),
            resize: vi.fn(),
            kill: vi.fn(),
            onData: () => ({ dispose: () => undefined }),
            onExit: () => ({ dispose: () => undefined }),
          } as unknown as IPty
        }
      ),
      killOrphan: vi.fn(),
      stop: vi.fn(() => Promise.resolve()),
    }
    ;(pty as unknown as { processes: typeof supervisor }).processes = supervisor
    return { pty, spawned, notices }
  }

  return { home, cwd, transcriptDir, db, writeTranscript, addProjectTask, makePty }
}

const sessionIssueOf = (db: StudioDb, nodeId: string): string | null | undefined =>
  db.getNode(nodeId)?.session_issue

const openSegmentCount = (db: StudioDb, sessionId: string): number =>
  Number(
    (
      db.db
        .prepare(
          'SELECT COUNT(*) AS c FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL'
        )
        .get(sessionId) as { c: number }
    ).c
  )

describe('CUA cross-task / cross-project session isolation (3-wave replay)', () => {
  it('Wave 1: unbound node on cold restore never steals a sibling fresh transcript by mtime across tasks/projects', async () => {
    const h = setupHarness()

    // Voxt (Project A / Task A) and CUA (Project B / Task B) share the exact same cwd. Voxt's
    // pre-crash CLI had not flushed its first line yet, so both are queued with session_id=null.
    const pVoxt = h.addProjectTask('p-research', 't-voxt', 'n-voxt-root', h.cwd, {
      status: 'running' as NodeStatus,
    })
    const pCua = h.addProjectTask('p-cua', 't-cua', 'n-cua-root', h.cwd, {
      status: 'idle' as NodeStatus,
      startup_command: 'claude --continue',
    })
    h.db.replaceRecoveryEntries([
      {
        node_id: 'n-voxt-root',
        task_id: 't-voxt',
        project_id: pVoxt,
        node_name: 'n-voxt-root',
        source: 'crash',
        was_status: 'running',
        needs_continue: false,
        had_interaction: false,
        session_id: null,
        priority: 10,
        state: 'pending',
        error: null,
        captured_at: Date.now(),
        continued_at: null,
        updated_at: Date.now(),
      },
      {
        node_id: 'n-cua-root',
        task_id: 't-cua',
        project_id: pCua,
        node_name: 'n-cua-root',
        source: 'crash',
        was_status: 'idle',
        needs_continue: false,
        had_interaction: false,
        session_id: null,
        priority: 20,
        state: 'pending',
        error: null,
        captured_at: Date.now(),
        continued_at: null,
        updated_at: Date.now(),
      },
    ])
    h.db.resetActiveStatuses()

    // CUA restores while Voxt is still queued in recovery_entries (live/provisional maps empty).
    const cold = h.makePty()
    await cold.pty.start('n-cua-root')
    // Voxt's pre-crash CLI flushes its first transcript line only now, after CUA's snapshot.
    h.writeTranscript(S_VOXT, 'voxt research prompt')
    cold.pty.flushSessionCapture('n-cua-root')
    expect(h.db.getNode('n-cua-root')?.session_id).not.toBe(S_VOXT)
    expect(cold.spawned.get('n-cua-root')?.args).not.toContain(S_VOXT)

    // Even after the full recovery wave, CUA must bind only its own session, never Voxt's.
    const recovery = new RecoveryManager(h.db, cold.pty, () => undefined, {
      concurrency: 4,
      staggerMs: 0,
    })
    try {
      await recovery.start({ auto: true })
      h.writeTranscript(S_CUA_TRUE, 'cua true first prompt')
      cold.pty.flushSessionCapture('n-voxt-root')
      cold.pty.flushSessionCapture('n-cua-root')
      expect(h.db.getNode('n-cua-root')?.session_id).not.toBe(S_VOXT)
      expect(h.db.getNode('n-voxt-root')?.session_id).not.toBe(S_CUA_TRUE)
      const voxtSid = h.db.getNode('n-voxt-root')?.session_id
      if (voxtSid) expect(voxtSid).toBe(S_VOXT)
    } finally {
      recovery.stop()
    }
  })

  it('Wave 2: legacy duplicate open segments converge on migration and concurrent teardown claims cannot double-own a session', () => {
    const dbDir = makeDir('studio-cua-legacy-db-')
    const dbPath = join(dbDir, 'studio.db')
    const h = setupHarness(dbPath)
    h.addProjectTask('p-a', 't-owner', 'n-owner', h.cwd, { session_id: S_WAVE2 })
    h.addProjectTask('p-b', 't-intruder', 'n-intruder', h.cwd, { session_id: null })
    h.db.close()

    // Simulate a polluted pre-fix DB: drop unique indexes and insert a dangling open duplicate.
    const legacy = new DatabaseSync(dbPath)
    legacy.exec('DROP INDEX IF EXISTS idx_node_session_segments_open_session_unique')
    legacy.exec('DROP INDEX IF EXISTS idx_nodes_active_session_unique')
    legacy
      .prepare(
        `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
         VALUES ('seg-dup-open', 'n-intruder', 't-intruder', 99, 'resume', 'claude-isolated', ?, ?, ?, NULL)`
      )
      .run(S_WAVE2, h.cwd, Date.now() + 5000)
    legacy.close()

    const migrated = new StudioDb(dbPath)
    dbs.push(migrated)
    expect(openSegmentCount(migrated, S_WAVE2)).toBe(1)
    const openOwner = migrated.db
      .prepare(
        'SELECT node_id FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL'
      )
      .get(S_WAVE2) as { node_id: string }
    expect(openOwner.node_id).toBe('n-owner')
    expect(migrated.getNode('n-owner')?.session_id).toBe(S_WAVE2)

    // Reopening is idempotent; explicit claim of another node's session is refused.
    const claim = claimNodeSession(migrated, 'n-intruder', S_WAVE2)
    expect(claim).toMatchObject({ ok: false, reason: 'claimed', holder: { id: 'n-owner' } })
    expect(openSegmentCount(migrated, S_WAVE2)).toBe(1)
  })

  it('Wave 3: polluted nodes.session_id + recovery_entries + self segment history refuses --resume of another node session', async () => {
    const h = setupHarness()
    h.addProjectTask('p-release', 't-release', 'n-release-eng', h.cwd, { session_id: S_RELEASE })
    const pCua = h.addProjectTask('p-cua', 't-cua', 'n-cua-worker', h.cwd, { session_id: null })
    h.writeTranscript(S_RELEASE, 'release engineering private context')

    // Release-Eng legitimately captures S_RELEASE first (persists owner fingerprint + open segment).
    const first = h.makePty()
    await first.pty.start('n-release-eng')
    first.pty.flushSessionCapture('n-release-eng')
    await first.pty.stop('n-release-eng')
    expect(h.db.getNode('n-release-eng')?.session_id).toBe(S_RELEASE)

    // Pollute the CUA worker exactly as in the 21:25 wave: nodes.session_id, recovery_entries,
    // and its own historical segment all point at S_RELEASE.
    h.db.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(S_RELEASE, 'n-cua-worker')
    h.db.db
      .prepare('UPDATE node_session_segments SET ended_at = 1, session_id = ? WHERE node_id = ?')
      .run(S_RELEASE, 'n-cua-worker')
    h.db.replaceRecoveryEntries([
      {
        node_id: 'n-cua-worker',
        task_id: 't-cua',
        project_id: pCua,
        node_name: 'n-cua-worker',
        source: 'shutdown',
        was_status: 'idle',
        needs_continue: false,
        had_interaction: true,
        session_id: S_RELEASE,
        priority: 10,
        state: 'pending',
        error: null,
        captured_at: Date.now(),
        continued_at: null,
        updated_at: Date.now(),
      },
    ])

    const cold = h.makePty()
    const recovery = new RecoveryManager(h.db, cold.pty, () => undefined, {
      concurrency: 1,
      staggerMs: 0,
    })
    try {
      await recovery.start({ auto: true })
      const args = cold.spawned.get('n-cua-worker')?.args ?? []
      expect(args).not.toContain(S_RELEASE)
      expect(args).not.toContain('--resume')
      expect(h.db.getNode('n-release-eng')?.session_id).toBe(S_RELEASE)
      expect(sessionIssueOf(h.db, 'n-cua-worker')).toBe('owner_conflict')
      expect(h.db.getNode('n-cua-worker')?.status).toBe('stopped')
    } finally {
      recovery.stop()
    }
  })

  it('T4: materialized session with missing transcript enters session_issue without overwriting; unmaterialized pinned UUID still opens cleanly', async () => {
    const h = setupHarness()
    h.addProjectTask('p-voxt', 't-voxt', 'n-lost', h.cwd, { session_id: S_LOST })
    h.addProjectTask('p-voxt', 't-voxt-fresh', 'n-fresh', h.cwd, { session_id: null })

    // n-lost previously captured a real transcript on disk, then the file was moved/lost.
    const lostFile = h.writeTranscript(S_LOST, 'captured voxt turn')
    const first = h.makePty()
    await first.pty.start('n-lost')
    first.pty.flushSessionCapture('n-lost')
    await first.pty.stop('n-lost')
    expect(h.db.getNode('n-lost')?.session_id).toBe(S_LOST)
    rmSync(lostFile)
    h.writeTranscript('77777777-7777-4777-8777-777777777777', 'unrelated sibling transcript')

    const cold = h.makePty()
    await cold.pty.start('n-lost').catch(() => undefined)
    expect(cold.spawned.has('n-lost')).toBe(false)
    expect(h.db.getNode('n-lost')?.session_id).toBe(S_LOST)
    expect(h.db.getNode('n-lost')?.status).toBe('stopped')
    expect(sessionIssueOf(h.db, 'n-lost')).toBe('missing_transcript')

    // A pinned fresh UUID that never materialized on disk (stopped before first write) is NOT
    // a lost session: it still starts with --session-id <same uuid>.
    h.db.updateNode('n-fresh', { session_id: S_UNMATERIALIZED })
    await cold.pty.start('n-fresh')
    const freshArgs = cold.spawned.get('n-fresh')?.args ?? []
    expect(freshArgs).toContain('--session-id')
    expect(freshArgs).toContain(S_UNMATERIALIZED)
    expect(freshArgs).not.toContain('--resume')
    expect(sessionIssueOf(h.db, 'n-fresh')).toBeNull()
  })

  it('Wake-nulling amplifier: waking a conflicted victim never clears session_id or steals a third node session', async () => {
    const h = setupHarness()
    h.addProjectTask('p-a', 't-thief', 'n-thief', h.cwd, { session_id: S_CUA_TRUE })
    h.addProjectTask('p-b', 't-victim', 'n-victim', h.cwd, { session_id: null })
    h.addProjectTask('p-c', 't-third', 'n-third', h.cwd, { session_id: S_RELEASE })

    // Legacy polluted DB: n-thief holds S_CUA_TRUE and registered the earliest surviving segment;
    // n-victim also points at S_CUA_TRUE (stopped) with a later segment.
    h.db.db
      .prepare('UPDATE nodes SET session_id = ?, status = ? WHERE id = ?')
      .run(S_CUA_TRUE, 'stopped', 'n-victim')
    // Close the thief's open segment so the partial unique index admits the polluted late segment.
    h.db.db
      .prepare('UPDATE node_session_segments SET ended_at = started_at WHERE node_id = ?')
      .run('n-thief')
    h.db.db
      .prepare(
        `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
         VALUES ('seg-victim-late', 'n-victim', 't-victim', 2, 'resume', 'claude-isolated', ?, ?, ?, NULL)`
      )
      .run(S_CUA_TRUE, h.cwd, Date.now() + 10_000)
    h.db.db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run('running', 'n-thief')
    h.writeTranscript(S_CUA_TRUE, 'victim original context')
    h.writeTranscript(S_RELEASE, 'third node private context', 2_000)

    const cold = h.makePty()
    await cold.pty.start('n-victim').catch(() => undefined)
    expect(cold.spawned.has('n-victim')).toBe(false)
    expect(h.db.getNode('n-victim')).toMatchObject({
      session_id: S_CUA_TRUE,
      status: 'stopped',
      session_issue: 'owner_conflict',
    })

    // Even if the thief later stops and an unrelated sibling transcript has a newer mtime,
    // the blocked victim never turns unbound and adopts S_RELEASE.
    cold.pty.flushSessionCapture('n-victim')
    expect(h.db.getNode('n-victim')?.session_id).toBe(S_CUA_TRUE)
    expect(h.db.getNode('n-third')?.session_id).toBe(S_RELEASE)
  })
})
