import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { clearConflictingSessionOnActivation } from '../../src/kernel/db-session-guard.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'

const BOSS_ID = 'n-797fd3e0'
const LEAD_ID = 'n-05679eff'
const BOSS_SESSION = '3e995d52-0000-4000-8000-000000000001'
const BOSS_FORK = '3e995d52-1111-4000-8000-0000000000aa'
const LEAD_SESSION = '4f112233-0000-4000-8000-000000000002'
const LEAD_FORK = '4f112233-1111-4000-8000-0000000000bb'
const BOSS_TIP = 'aaaaaaaa-0000-4000-8000-000000000001'
const LEAD_TIP = 'bbbbbbbb-0000-4000-8000-000000000002'
const FORK_TURN = 'cccccccc-0000-4000-8000-000000000003'

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(async () => {
  vi.useRealTimers()
  for (const pty of managers.splice(0)) {
    pty.lifecycle.beginShutdown()
    await pty.stopAll({ graceful: false, permanent: true })
  }
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const writeClaudeTranscript = (
  transcriptDir: string,
  cwd: string,
  sessionId: string,
  tipUuid: string,
  opts: { historicalContinue?: boolean } = {}
) => {
  mkdirSync(transcriptDir, { recursive: true })
  const file = join(transcriptDir, `${sessionId}.jsonl`)
  const rows: unknown[] = [
    {
      type: 'user',
      sessionId,
      cwd,
      uuid: tipUuid,
      parentUuid: null,
      message: { role: 'user', content: opts.historicalContinue ? 'continue' : 'work item' },
    },
  ]
  writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`)
  return file
}

const forkClaudeTranscript = (
  sourceFile: string,
  transcriptDir: string,
  forkSessionId: string,
  parentTipUuid: string
) => {
  const file = join(transcriptDir, `${forkSessionId}.jsonl`)
  const copy = readFileSync(sourceFile, 'utf8')
  const nextTurn = `${JSON.stringify({
    type: 'assistant',
    sessionId: forkSessionId,
    uuid: forkSessionId === BOSS_FORK ? FORK_TURN : 'dddddddd-0000-4000-8000-000000000004',
    parentUuid: parentTipUuid,
    message: { role: 'assistant', content: 'resumed' },
  })}\n`
  writeFileSync(file, `${copy}${nextTurn}`)
  return file
}

const fakeProc = (): IPty =>
  ({
    pid: process.pid,
    cols: 120,
    rows: 40,
    process: 'claude',
    handleFlowControl: false,
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    resize() {},
    write() {},
    kill() {},
    pause() {},
    resume() {},
    clear() {},
  }) as unknown as IPty

const setupSameCwdPair = () => {
  const home = makeDir('studio-conc-home-')
  const cwd = makeDir('studio-conc-cwd-')
  const transcriptDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  const db = new StudioDb(':memory:')
  dbs.push(db)
  db.upsertPreset({
    id: 'claude-isolated',
    base_preset_id: 'claude',
    display_name: 'Claude Isolated',
    command: 'claude',
    env: { HOME: home },
  })
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const boss = {
    id: BOSS_ID,
    task_id: 't-1',
    parent_id: null,
    name: 'boss',
    role: 'leader' as const,
    emoji: null,
    preset_id: 'claude-isolated',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'stopped' as const,
    session_id: BOSS_SESSION,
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
      root_node_id: BOSS_ID,
      created_at: now,
      updated_at: now,
    },
    boss,
    'auth'
  )
  const lead = db.createNode({
    id: LEAD_ID,
    task_id: 't-1',
    parent_id: BOSS_ID,
    name: 'dev-lead',
    role: 'worker',
    emoji: null,
    preset_id: 'claude-isolated',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'stopped',
    session_id: LEAD_SESSION,
    last_active_at: null,
    exit_code: null,
  }).node
  return { home, cwd, transcriptDir, db, boss, lead }
}

const liveMap = (pty: PtyManager) =>
  (pty as unknown as { liveNodes: Map<string, LiveNode> }).liveNodes

describe('same-cwd concurrent startup resume binding', () => {
  it('binds each --resume fork to its own transcript owner regardless of nodeId order or 8s window', async () => {
    const { cwd, transcriptDir, db } = setupSameCwdPair()
    const bossFile = writeClaudeTranscript(transcriptDir, cwd, BOSS_SESSION, BOSS_TIP, {
      historicalContinue: true,
    })
    const leadFile = writeClaudeTranscript(transcriptDir, cwd, LEAD_SESSION, LEAD_TIP)

    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    managers.push(pty)
    let bossForkWritten = false
    let leadForkWritten = false
    const writeForks = () => {
      if (bossForkWritten) forkClaudeTranscript(bossFile, transcriptDir, BOSS_FORK, BOSS_TIP)
      if (leadForkWritten) forkClaudeTranscript(leadFile, transcriptDir, LEAD_FORK, LEAD_TIP)
    }
    ;(pty as unknown as { processes: unknown }).processes = {
      spawn: async ({ launch }: { launch: { args: string[] } }) => {
        const resumeId = launch.args[launch.args.indexOf('--resume') + 1]
        if (resumeId === BOSS_SESSION) bossForkWritten = true
        if (resumeId === LEAD_SESSION) leadForkWritten = true
        return fakeProc()
      },
      stop: async () => undefined,
      killOrphan: () => undefined,
    }

    await Promise.all([pty.start(BOSS_ID), pty.start(LEAD_ID)])
    const bossLive = liveMap(pty).get(BOSS_ID)
    const leadLive = liveMap(pty).get(LEAD_ID)
    expect(bossLive?.boundFile).toBe(bossFile)
    expect(leadLive?.boundFile).toBe(leadFile)
    expect(leadLive?.nodeId.localeCompare(bossLive?.nodeId ?? '')).toBeLessThan(0)

    // Simulate `claude --resume` copying each transcript into a new session file on startup.
    writeForks()
    await vi.advanceTimersByTimeAsync(400)
    bossLive?.sessionCapture?.flushNow()
    leadLive?.sessionCapture?.flushNow()

    expect(bossLive?.boundSessionId).toBe(BOSS_FORK)
    expect(leadLive?.boundSessionId).toBe(LEAD_FORK)
    expect(db.getNode(BOSS_ID)?.session_id).toBe(BOSS_FORK)
    expect(db.getNode(LEAD_ID)?.session_id).toBe(LEAD_FORK)

    await vi.advanceTimersByTimeAsync(9000)
    bossLive?.sessionCapture?.flushNow()
    leadLive?.sessionCapture?.flushNow()
    expect(db.getNode(BOSS_ID)?.session_id).toBe(BOSS_FORK)
    expect(db.getNode(LEAD_ID)?.session_id).toBe(LEAD_FORK)
  })

  it("keeps a stopped node's session_id reserved while it is queued for recovery and untouched on activation", () => {
    const { cwd, transcriptDir, db, boss, lead } = setupSameCwdPair()
    writeClaudeTranscript(transcriptDir, cwd, BOSS_SESSION, BOSS_TIP)

    db.replaceRecoveryEntries([
      {
        node_id: boss.id,
        task_id: boss.task_id,
        project_id: 'p-1',
        node_name: 'boss',
        source: 'shutdown',
        was_status: 'idle',
        needs_continue: true,
        had_interaction: true,
        session_id: BOSS_SESSION,
        priority: 10,
        state: 'pending',
        error: null,
        captured_at: Date.now(),
        continued_at: null,
        updated_at: Date.now(),
      },
    ])

    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    managers.push(pty)
    const live = {
      nodeId: lead.id,
      startedAt: Date.now() - 1000,
      boundSessionId: LEAD_SESSION,
      boundFile: null,
      boundAt: Date.now() - 1000,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
      userStopped: false,
      disposed: false,
      capabilities: { brand: 'claude' },
    } as unknown as LiveNode
    liveMap(pty).set(lead.id, live)

    // Dev-Lead cannot treat Boss's pre-resume session as unclaimed while Boss awaits recovery.
    const claimed = (
      pty as unknown as {
        sessions: { claims: { isClaimedByOther: (nodeId: string, sessionId: string) => boolean } }
      }
    ).sessions.claims.isClaimedByOther(lead.id, BOSS_SESSION)
    expect(claimed).toBe(true)

    // Activating Boss must NOT clear Boss's session_id (nobody else could claim it).
    clearConflictingSessionOnActivation(db, boss.id, 'starting')
    expect(db.getNode(boss.id)?.session_id).toBe(BOSS_SESSION)
    liveMap(pty).clear()
  })

  it('defers a sibling fork even while its owner is still in the pre-spawn provisional window', async () => {
    const { cwd, transcriptDir, db } = setupSameCwdPair()
    const bossFile = writeClaudeTranscript(transcriptDir, cwd, BOSS_SESSION, BOSS_TIP)
    const leadFile = writeClaudeTranscript(transcriptDir, cwd, LEAD_SESSION, LEAD_TIP)

    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    managers.push(pty)
    let releaseBossSpawn: () => void = () => {}
    const bossSpawnGate = new Promise<void>((resolve) => {
      releaseBossSpawn = resolve
    })
    ;(pty as unknown as { processes: unknown }).processes = {
      spawn: async ({ launch }: { launch: { args: string[] } }) => {
        const resumeId = launch.args[launch.args.indexOf('--resume') + 1]
        if (resumeId === LEAD_SESSION) {
          forkClaudeTranscript(leadFile, transcriptDir, LEAD_FORK, LEAD_TIP)
          return fakeProc()
        }
        // Boss's CLI writes its fork immediately, while PTY spawn resolves a moment later.
        forkClaudeTranscript(bossFile, transcriptDir, BOSS_FORK, BOSS_TIP)
        await bossSpawnGate
        return fakeProc()
      },
      stop: async () => undefined,
      killOrphan: () => undefined,
    }

    const bossStart = pty.start(BOSS_ID)
    try {
      await pty.start(LEAD_ID)
      await vi.advanceTimersByTimeAsync(400)
      const leadLive = liveMap(pty).get(LEAD_ID)
      leadLive?.sessionCapture?.flushNow()

      expect(leadLive?.boundSessionId).toBe(LEAD_FORK)
      expect(db.getNode(LEAD_ID)?.session_id).toBe(LEAD_FORK)
    } finally {
      releaseBossSpawn()
      await bossStart
    }
    await vi.advanceTimersByTimeAsync(400)
    const bossLive = liveMap(pty).get(BOSS_ID)
    bossLive?.sessionCapture?.flushNow()
    expect(bossLive?.boundSessionId).toBe(BOSS_FORK)
    expect(db.getNode(BOSS_ID)?.session_id).toBe(BOSS_FORK)
    expect(db.getNode(LEAD_ID)?.session_id).toBe(LEAD_FORK)
  })
})
