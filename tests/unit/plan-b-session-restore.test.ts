import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import type { AgentNode, ResolvedLaunch } from '../../src/shared/types.ts'

const S_BOSS = '26fcfa96-1111-4111-8111-111111111111'
const S_QA = 'b551cf24-2222-4222-8222-222222222222'
const S_RELEASE = 'de5f2856-3333-4333-8333-333333333333'
const ALL_BOUND_TARGETS = [S_BOSS, S_QA] as const

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const pty of managers.splice(0)) {
    pty.lifecycle.beginShutdown()
    await pty.stopAll({ graceful: false, permanent: true })
  }
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

const makeNode = (id: string, taskId: string, parentId: string | null, cwd: string): AgentNode => ({
  id,
  task_id: taskId,
  parent_id: parentId,
  name: id,
  role: parentId ? 'worker' : 'leader',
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
  created_at: Date.now(),
  updated_at: Date.now(),
})

const makePty = (db: StudioDb) => {
  const pty = new PtyManager(
    db,
    { onTerminal: () => undefined, onNodesChanged: () => undefined },
    (node) => ({ AGENT_STUDIO_NODE_ID: node.id })
  )
  managers.push(pty)
  const spawned = new Map<string, ResolvedLaunch>()
  const supervisor = {
    spawn: vi.fn(
      async ({ launch, env }: { launch: ResolvedLaunch; env: Record<string, string> }) => {
        spawned.set(env.AGENT_STUDIO_NODE_ID ?? '', launch)
        return {
          pid: 910000 + spawned.size,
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
  return { pty, spawned }
}

const applyOfflinePlanBMetadata = (db: StudioDb, targets: Array<[string, string | null]>): void => {
  for (const [nodeId] of targets) {
    db.db.prepare('UPDATE nodes SET session_id = NULL WHERE id = ?').run(nodeId)
  }
  for (const [nodeId, targetSid] of targets) {
    const open = db.db
      .prepare(
        'SELECT id, session_id FROM node_session_segments WHERE node_id = ? AND ended_at IS NULL'
      )
      .all(nodeId) as Array<{ id: string; session_id: string | null }>
    for (const seg of open) {
      if ((seg.session_id ?? null) !== targetSid) {
        db.db
          .prepare('UPDATE node_session_segments SET ended_at = ? WHERE id = ?')
          .run(Date.now(), seg.id)
      }
    }
    db.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(targetSid, nodeId)
    db.db
      .prepare('UPDATE recovery_entries SET session_id = ? WHERE node_id = ?')
      .run(targetSid, nodeId)
    const node = db.getNode(nodeId)
    if (targetSid && node) ensureNodeSessionSegment(db.db, { ...node, session_id: targetSid })
  }
}

describe('Plan B offline session metadata repair + cold-start session association', () => {
  it('restores Boss and QA-Lead to their Plan B sessions, gives fresh null node its own pinned session, and never cross-binds on sibling writes', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-planb-home-')))
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'studio-planb-cwd-')))
    const configDir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-planb-claude-')))
    dirs.push(home, cwd, configDir)
    vi.stubEnv('AGENT_STUDIO_HOME', home)
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
    const transcriptDir = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(transcriptDir, { recursive: true })
    let clock = Date.now()
    const writeTranscript = (sessionId: string, prompt: string) => {
      const file = join(transcriptDir, `${sessionId}.jsonl`)
      writeFileSync(
        file,
        `${JSON.stringify({
          type: 'user',
          cwd,
          sessionId,
          uuid: `${sessionId}-${clock}`,
          parentUuid: null,
          message: { role: 'user', content: prompt },
        })}\n`
      )
      clock += 1000
      utimesSync(file, clock / 1000, clock / 1000)
    }

    const db = new StudioDb(':memory:')
    dbs.push(db)
    const project = db.createProject({ name: 'proj', root_dir: cwd })
    const seedTask = (taskId: string, rootId: string) =>
      db.insertTaskWithRoot(
        {
          id: taskId,
          project_id: project.id,
          name: taskId,
          root_node_id: rootId,
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        makeNode(rootId, taskId, null, cwd),
        `secret-${rootId}`
      )
    seedTask('t-main', 'n-boss')
    seedTask('t-other', 'n-rel')
    for (const id of ['n-qa', 'n-gpui']) {
      db.createNode({
        ...makeNode(id, 't-main', 'n-boss', cwd),
        last_active_at: null,
        exit_code: null,
      })
    }
    for (const [id, sid] of [
      ['n-boss', S_BOSS],
      ['n-qa', S_QA],
      ['n-rel', S_RELEASE],
    ] as const) {
      writeTranscript(sid, `history for ${id}`)
      db.updateNode(id, { session_id: sid, status: 'stopped' })
    }

    // Reproduce the live 950328e polluted state observed in the read-only dry-run:
    // Boss holds 26fcfa96 (S_BOSS) while QA-Lead has session_id=null with a polluted open segment
    // pointing at S_RELEASE (de5f2856) and GPUI has session_id=null.
    db.updateNode('n-qa', { session_id: null, status: 'stopped' })
    const first = makePty(db)
    await first.pty.start('n-boss')
    await first.pty.start('n-qa')
    await first.pty.start('n-gpui')
    const bossNode = db.getNode('n-boss')
    if (!bossNode) throw new Error('missing boss node')
    ensureNodeSessionSegment(db.db, { ...bossNode, session_id: S_QA }, Date.now() - 10_000)
    ensureNodeSessionSegment(db.db, { ...bossNode, session_id: S_BOSS }, Date.now() - 9_000)
    db.db
      .prepare(
        "UPDATE node_session_segments SET session_id = ? WHERE node_id = 'n-qa' AND ended_at IS NULL"
      )
      .run(S_RELEASE)
    db.db.prepare("UPDATE nodes SET session_id = NULL WHERE id IN ('n-qa', 'n-gpui')").run()
    expect(db.getNode('n-boss')?.session_id).toBe(S_BOSS)
    expect(db.getNode('n-qa')?.session_id).toBeNull()
    expect(db.getNode('n-gpui')?.session_id).toBeNull()

    // Graceful quit snapshot + stopAll must preserve node session pointers.
    first.pty.lifecycle.beginShutdown()
    const snapshot = first.pty.captureShutdownRecoverySnapshot()
    db.replaceRecoveryEntries(
      snapshot.map((entry) => ({ ...entry, needs_continue: false })),
      { preserveUnresolvedFailed: true }
    )
    await first.pty.stopAll({ graceful: true, permanent: true })
    expect(db.getNode('n-boss')?.session_id).toBe(S_BOSS)
    expect(db.getNode('n-qa')?.session_id).toBeNull()
    expect(db.getNode('n-gpui')?.session_id).toBeNull()

    // Offline window Plan B metadata repair on the closed DB, then kernel boot resetActiveStatuses.
    applyOfflinePlanBMetadata(db, [
      ['n-boss', S_BOSS],
      ['n-qa', S_QA],
      ['n-gpui', null],
    ])
    expect(db.getNode('n-boss')?.session_id).toBe(S_BOSS)
    expect(db.getNode('n-qa')?.session_id).toBe(S_QA)
    expect(db.getNode('n-gpui')?.session_id).toBeNull()
    expect(db.getNode('n-rel')?.session_id).toBe(S_RELEASE)
    for (const [nodeId, sid] of [
      ['n-boss', S_BOSS],
      ['n-qa', S_QA],
      ['n-gpui', null],
    ] as const) {
      expect(db.getRecoveryEntry(nodeId)).toMatchObject({ state: 'pending', session_id: sid })
    }
    db.resetActiveStatuses()
    expect(db.getNode('n-boss')?.session_id).toBe(S_BOSS)
    expect(db.getNode('n-qa')?.session_id).toBe(S_QA)
    expect(db.getNode('n-gpui')?.session_id).toBeNull()

    // Cold start under new kernel process + real RecoveryManager.
    const cold = makePty(db)
    const recovery = new RecoveryManager(db, cold.pty, () => undefined, {
      concurrency: 3,
      staggerMs: 0,
    })
    try {
      await recovery.start({ auto: true })
      const bossArgs = cold.spawned.get('n-boss')?.args ?? []
      const qaArgs = cold.spawned.get('n-qa')?.args ?? []
      const gpuiLaunch = cold.spawned.get('n-gpui')
      const freshUuid = gpuiLaunch?.freshSessionId ?? ''
      expect(bossArgs).toContain('--resume')
      expect(bossArgs).toContain(S_BOSS)
      expect(bossArgs).not.toContain(S_QA)
      expect(qaArgs).toContain('--resume')
      expect(qaArgs).toContain(S_QA)
      expect(qaArgs).not.toContain(S_BOSS)
      expect(qaArgs).not.toContain(S_RELEASE)
      expect(freshUuid).not.toBe('')
      expect(ALL_BOUND_TARGETS).not.toContain(freshUuid)
      expect(freshUuid).not.toBe(S_RELEASE)
      expect(gpuiLaunch?.args).toContain('--session-id')
      expect(gpuiLaunch?.args).toContain(freshUuid)
      expect(gpuiLaunch?.args).not.toContain('--resume')
      expect(gpuiLaunch?.args).not.toContain('--continue')

      // Fresh node writes its pinned session file, while siblings write newer sibling transcripts.
      writeTranscript(freshUuid, 'fresh user turn for GPUI node')
      writeTranscript(S_BOSS, 'boss continuing its own 26fcfa96 context')
      writeTranscript(S_QA, 'qa continuing its own b551cf24 context')
      writeTranscript(S_RELEASE, 'release-eng updating de5f2856 in same cwd')
      cold.pty.flushSessionCapture('n-gpui')
      cold.pty.flushSessionCapture('n-qa')
      cold.pty.flushSessionCapture('n-boss')

      expect(db.getNode('n-boss')?.session_id).toBe(S_BOSS)
      expect(db.getNode('n-qa')?.session_id).toBe(S_QA)
      expect(db.getNode('n-gpui')?.session_id).toBe(freshUuid)
      expect(db.getNode('n-rel')?.session_id).toBe(S_RELEASE)
      expect(db.getNode('n-gpui')?.session_id).not.toBe(S_BOSS)
      expect(db.getNode('n-gpui')?.session_id).not.toBe(S_QA)
    } finally {
      recovery.stop()
    }
  })
})
