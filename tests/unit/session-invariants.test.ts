import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { ensureNodeSessionSegment } from '../../src/kernel/db-session-segments.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import type { SessionCaptureCandidate } from '../../src/kernel/session-capture.ts'
import type { AgentNode, ResolvedLaunch } from '../../src/shared/types.ts'

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const ID_X = 'cccccccc-3333-4333-8333-333333333333'
const ID_FOREIGN = 'dddddddd-4444-4444-8444-444444444444'
const ID_EXPLICIT = 'eeeeeeee-5555-4555-8555-555555555555'

const dirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('explicit fresh session', () => {
  it.each([
    ['claude', 'claude --resume "@ID_A@" --model sonnet', 'claude --model sonnet'],
    ['codex', 'codex resume @ID_A@ --model "model-name"', 'codex --model "model-name"'],
    ['codex', 'codex -c model="demo" resume @ID_A@', 'codex -c model="demo"'],
    ['codex', 'codex --config "model=demo" resume @ID_A@', 'codex --config "model=demo"'],
    ['codex', 'codex resume @ID_A@ -c "model=demo"', 'codex -c "model=demo"'],
    ['codex', 'codex resume @ID_A@ --config model="demo"', 'codex --config model="demo"'],
    ['codex', 'codex -c "model=demo"', 'codex -c "model=demo"'],
    ['codex', 'codex --config "model=demo"', 'codex --config "model=demo"'],
    ['claude', 'claude -c --model sonnet', 'claude --model sonnet'],
    ['kimi', 'kimi --session="session_@ID_A@" --auto', 'kimi --auto'],
  ])('strips %s recovery args while preserving the rest of the launch command', async (brand, input, expected) => {
    const { db, pty, service } = setup()
    const startupCommand = input.replace('@ID_A@', ID_A)
    db.updateNode('n-a', { preset_id: brand, startup_command: startupCommand })
    await service.restartNode('t-1', 'n-a')
    expect(db.getNode('n-a')?.startup_command).toBe(startupCommand)

    const fresh = await service.setNodeSession('t-1', 'n-a', null, false)
    expect(fresh.startup_command).toBe(expected)
    expect(buildNodeLaunch(db, fresh, { resume: true }).args.at(-1)).not.toContain(ID_A)
    await pty.stopAll()
  })

  it.each([
    'claude --resume @ID_A@ && echo done',
    'bash -lc "claude --resume @ID_A@"',
    'claude --resume @ID_A@;echo done',
    'claude --session-id @ID_A@',
    'codex resume -c "model=demo" @ID_A@',
    'codex resume --config "model=demo" @ID_A@',
  ])('rejects an unsafe fresh command before stopping its PTY', async (input) => {
    const { db, pty, service } = setup()
    await service.startNode('t-1', 'n-a')
    const startupCommand = input.replace('@ID_A@', ID_A)
    db.updateNode('n-a', { startup_command: startupCommand })

    await expect(service.setNodeSession('t-1', 'n-a', null, true)).rejects.toThrow(
      /请先修改自定义启动指令/
    )
    expect(pty.isLive('n-a')).toBe(true)
    expect(db.getNode('n-a')).toMatchObject({ session_id: ID_A, startup_command: startupCommand })
    await pty.stopAll()
  })

  it('rolls back command and binding together when creating the fresh segment fails', async () => {
    const { db, service } = setup()
    const startupCommand = 'claude --resume @ID_A@'.replace('@ID_A@', ID_A)
    db.updateNode('n-a', { startup_command: startupCommand })
    ensureNodeSessionSegment(db.db, db.getNode('n-a')!)
    db.db.exec(
      "CREATE TRIGGER reject_fresh_segment BEFORE INSERT ON node_session_segments BEGIN SELECT RAISE(ABORT, 'test rollback'); END"
    )
    await expect(service.setNodeSession('t-1', 'n-a', null)).rejects.toThrow('test rollback')
    expect(db.getNode('n-a')).toMatchObject({ session_id: ID_A, startup_command: startupCommand })
  })
})

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const fakeProc = (pid: number) => {
  const exitCallbacks: Array<(ev: { exitCode: number; signal?: number }) => void> = []
  const proc = {
    pid,
    cols: 120,
    rows: 32,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    onData: () => ({ dispose: () => undefined }),
    onExit: (cb: (ev: { exitCode: number; signal?: number }) => void) => {
      exitCallbacks.push(cb)
      return { dispose: () => undefined }
    },
  }
  return { proc: proc as unknown as IPty, exitCallbacks }
}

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

const setup = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-inv-home-')))
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'studio-inv-cwd-')))
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-inv-claude-')))
  dirs.push(home, cwd, configDir)
  vi.stubEnv('AGENT_STUDIO_HOME', home)
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const transcriptDir = join(configDir, 'projects', slug)
  mkdirSync(transcriptDir, { recursive: true })
  let clock = Date.now()
  const writeTranscript = (sessionId: string, prompt = 'hello') => {
    const file = join(transcriptDir, `${sessionId}.jsonl`)
    writeFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        cwd,
        sessionId,
        uuid: sessionId,
        parentUuid: null,
        message: { role: 'user', content: prompt },
      })}\n`
    )
    clock += 1000
    utimesSync(file, clock / 1000, clock / 1000)
    return file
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
  seedTask('t-1', 'n-a')
  seedTask('t-2', 'n-x')
  for (const id of ['n-b', 'n-c', 'n-d']) {
    db.createNode({ ...makeNode(id, 't-1', 'n-a', cwd), last_active_at: null, exit_code: null })
  }
  const bindSeed = (id: string, sessionId: string | null) => {
    if (sessionId) writeTranscript(sessionId, `seed ${id}`)
    db.updateNode(id, { session_id: sessionId, status: 'stopped' })
  }
  bindSeed('n-a', ID_A)
  bindSeed('n-b', ID_B)
  bindSeed('n-c', null)
  bindSeed('n-x', ID_X)

  const terminal: Array<{ nodeId: string; data: string }> = []
  const serviceRef: { current?: StudioService } = {}
  const pty = new PtyManager(
    db,
    {
      onTerminal: (nodeId, data) => terminal.push({ nodeId, data }),
      onNodesChanged: () => undefined,
      onSessionIssue: (nodeId, issue, holderName) =>
        serviceRef.current?.handleSessionIssue(nodeId, issue, holderName),
    },
    (node) => ({ AGENT_STUDIO_NODE_ID: node.id })
  )
  const spawned = new Map<
    string,
    { exitCallbacks: Array<(ev: { exitCode: number }) => void>; launch: ResolvedLaunch }
  >()
  const gates = new Map<string, ReturnType<typeof deferred>>()
  const holdStops = { current: false }
  const supervisor = {
    spawn: vi.fn(
      async ({ launch, env }: { launch: ResolvedLaunch; env: Record<string, string> }) => {
        const next = fakeProc(99990000 + spawned.size)
        spawned.set(env.AGENT_STUDIO_NODE_ID ?? '', {
          exitCallbacks: next.exitCallbacks,
          launch,
        })
        return next.proc
      }
    ),
    killOrphan: vi.fn(),
    stop: vi.fn((liveNode: LiveNode) =>
      holdStops.current
        ? (gates.get(liveNode.nodeId)?.promise ?? Promise.resolve())
        : Promise.resolve()
    ),
  }
  for (const id of ['n-a', 'n-b', 'n-c', 'n-d', 'n-x']) gates.set(id, deferred())
  ;(pty as unknown as { processes: typeof supervisor }).processes = supervisor
  const live = (id: string) =>
    (pty as unknown as { liveNodes: Map<string, LiveNode> }).liveNodes.get(id)
  const arbiter = () => (pty as unknown as { sessions: SessionBindingArbiter }).sessions
  const segments = (nodeId?: string) =>
    db.db
      .prepare(
        nodeId
          ? 'SELECT session_id, kind FROM node_session_segments WHERE node_id = ? ORDER BY seq'
          : 'SELECT node_id, session_id, kind FROM node_session_segments ORDER BY node_id, seq'
      )
      .all(...(nodeId ? [nodeId] : []))
  const service = new StudioService(db, pty, {
    nodes: () => undefined,
    projects: () => undefined,
    tasks: () => undefined,
    presets: () => undefined,
  })
  serviceRef.current = service
  const exitNode = async (id: string) => {
    for (const cb of spawned.get(id)?.exitCallbacks ?? []) cb({ exitCode: 0 })
    gates.get(id)?.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    db,
    pty,
    service,
    transcriptDir,
    terminal,
    spawned,
    holdStops,
    live,
    arbiter,
    segments,
    writeTranscript,
    exitNode,
  }
}

interface ArbiterProbeHook {
  shouldDeferSessionCandidate: (
    nodeId: string,
    cwd: string,
    candidate: SessionCaptureCandidate
  ) => boolean
}

describe('Invariant 1: bound nodes never rebind on directory mtime or exit flushes', () => {
  it('keeps A on S_a when sibling B updates a newer transcript (with and without live peers)', async () => {
    const { db, pty, segments, writeTranscript } = setup()
    await Promise.all([pty.start('n-a'), pty.start('n-b')])
    const beforeA = segments('n-a')

    writeTranscript(ID_B, 'sibling b updated its transcript')
    writeTranscript(ID_FOREIGN, 'unrelated newest file in the same cwd')
    pty.flushSessionCapture('n-a')
    expect(db.getNode('n-a')?.session_id).toBe(ID_A)

    // Sibling B stops; A is now the only live node in cwd and still refuses foreign mtime.
    await pty.stop('n-b')
    writeTranscript(ID_FOREIGN, 'touched again while A runs alone')
    pty.flushSessionCapture('n-a')
    await pty.stop('n-a')

    expect(db.getNode('n-a')?.session_id).toBe(ID_A)
    expect(segments('n-a')).toEqual(beforeA)
    await pty.stopAll()
  })
})

describe('Invariant 3: shutdown freezes session discovery and recovery snapshots', () => {
  it('freezes a user-stopped node before its exit callback even when shutdown is not global', async () => {
    const { db, pty, live, segments, writeTranscript, holdStops, exitNode } = setup()
    await Promise.all([pty.start('n-a'), pty.start('n-b')])
    holdStops.current = true
    const beforeA = segments('n-a')

    const stopping = pty.stop('n-a', { graceful: true })
    expect(live('n-a')?.userStopped).toBe(true)
    writeTranscript(ID_B, 'b flushed during a teardown')
    writeTranscript(ID_FOREIGN, 'late foreign flush')
    pty.flushSessionCapture('n-a')
    await exitNode('n-a')
    await stopping

    expect(db.getNode('n-a')?.session_id).toBe(ID_A)
    expect(segments('n-a')).toEqual(beforeA)
    holdStops.current = false
    await pty.stopAll()
  })

  it('stopAll across same-task and cross-task same-cwd nodes never mutates bindings, segments, or recovery', async () => {
    const { db, pty, segments, writeTranscript, holdStops, exitNode } = setup()
    await Promise.all([pty.start('n-a'), pty.start('n-b'), pty.start('n-c'), pty.start('n-x')])
    const ids = ['n-a', 'n-b', 'n-c', 'n-x']
    const beforeBindings = ids.map((id) => db.getNode(id)?.session_id)
    const beforeSegments = segments()

    pty.lifecycle.beginShutdown()
    const snapshot = pty.captureShutdownRecoverySnapshot()
    db.replaceRecoveryEntries(snapshot, { preserveUnresolvedFailed: true })
    const snapshotByNode = new Map(snapshot.map((e) => [e.node_id, e.session_id]))

    holdStops.current = true
    const stopping = pty.stopAll({ graceful: true, permanent: true })
    // A exits first and becomes status='stopped' while B/C/X are still tearing down.
    await exitNode('n-a')
    expect(db.getNode('n-a')?.status).toBe('stopped')

    writeTranscript(ID_A, 'a touched its transcript on exit')
    writeTranscript(ID_FOREIGN, 'b wrote a brand new transcript on exit')
    for (const id of ['n-b', 'n-c', 'n-x']) pty.flushSessionCapture(id)
    for (const id of ['n-b', 'n-c', 'n-x']) await exitNode(id)
    await stopping

    expect(ids.map((id) => db.getNode(id)?.session_id)).toEqual(beforeBindings)
    expect(segments()).toEqual(beforeSegments)
    const recovery = new Map(db.listRecoveryEntries().map((e) => [e.node_id, e.session_id]))
    for (const [nodeId, sessionId] of snapshotByNode) {
      expect(recovery.get(nodeId)).toBe(sessionId)
    }
  })
})

describe('Invariant 2: CAS and ownership guards on session claims', () => {
  it('aborts an automatic claim with conflict when an explicit bind lands mid-probe', async () => {
    const { db, pty, arbiter, writeTranscript } = setup()
    await pty.start('n-c')
    expect(db.getNode('n-c')?.session_id).toBeNull()
    writeTranscript(ID_FOREIGN, 'candidate discovered after probe start')

    const sessions = arbiter()
    const hook = sessions as unknown as ArbiterProbeHook
    const original = hook.shouldDeferSessionCandidate
    let injected = false
    vi.spyOn(hook, 'shouldDeferSessionCandidate').mockImplementation((nodeId, cwd, candidate) => {
      if (!injected) {
        injected = true
        expect(claimNodeSession(db, 'n-c', ID_EXPLICIT)).toEqual({ ok: true, changed: true })
      }
      return original.call(sessions, nodeId, cwd, candidate)
    })

    pty.flushSessionCapture('n-c')
    expect(injected).toBe(true)
    expect(db.getNode('n-c')?.session_id).toBe(ID_EXPLICIT)

    expect(
      claimNodeSession(db, 'n-c', ID_FOREIGN, { autoCapture: true, expectedSessionId: null })
    ).toEqual({ ok: false, reason: 'conflict' })
    expect(db.getNode('n-c')?.session_id).toBe(ID_EXPLICIT)
    await pty.stopAll()
  })

  it('refuses auto-claiming sessions owned by stopped siblings via nodes.session_id or recent segments', async () => {
    vi.useFakeTimers()
    const { db, pty, writeTranscript } = setup()
    // n-b is stopped with nodes.session_id = ID_B; n-x is stopped with ID_X in another task.
    writeTranscript(ID_B, 'stopped sibling b transcript')
    await pty.start('n-c')
    vi.setSystemTime(Date.now() + 30_000)
    pty.flushSessionCapture('n-c')
    expect(db.getNode('n-c')?.session_id).toBeNull()
    expect(
      claimNodeSession(db, 'n-c', ID_B, { autoCapture: true, expectedSessionId: null })
    ).toMatchObject({ ok: false, reason: 'claimed', holder: { id: 'n-b' } })
    expect(
      claimNodeSession(db, 'n-c', ID_X, { autoCapture: true, expectedSessionId: null })
    ).toMatchObject({ ok: false, reason: 'claimed', holder: { id: 'n-x' } })

    // Sibling B moved to a newer /clear session on disk, then stopped with a cleared pointer;
    // its latest segment still owns ID_FOREIGN.
    claimNodeSession(db, 'n-b', ID_FOREIGN)
    db.updateNode('n-b', { session_id: null })
    writeTranscript(ID_FOREIGN, 'latest segment of stopped sibling')
    pty.flushSessionCapture('n-c')
    expect(db.getNode('n-c')?.session_id).toBeNull()
    expect(
      claimNodeSession(db, 'n-c', ID_FOREIGN, { autoCapture: true, expectedSessionId: null })
    ).toMatchObject({ ok: false, reason: 'claimed', holder: { id: 'n-b' } })
    await pty.stopAll()
  })

  it('refuses implicit cross-node session takeover while explicit setNodeSession transfers atomically without deadlock', async () => {
    const { db, pty, service, spawned, writeTranscript } = setup()
    await service.setNodeSession('t-1', 'n-b', ID_EXPLICIT, false)
    expect(db.getNode('n-b')).toMatchObject({ session_id: ID_EXPLICIT, status: 'stopped' })
    expect(claimNodeSession(db, 'n-b', ID_A)).toMatchObject({
      ok: false,
      reason: 'claimed',
      holder: { id: 'n-a' },
    })
    expect(db.getNode('n-b')?.session_id).toBe(ID_EXPLICIT)

    // Explicit user/RPC transfer closes the prior owner's open segment and clears its pointer.
    await service.setNodeSession('t-1', 'n-b', ID_A, false)
    expect(db.getNode('n-b')).toMatchObject({ session_id: ID_A, session_issue: null })
    expect(db.getNode('n-a')?.session_id).toBeNull()
    const openForA = db.db
      .prepare(
        'SELECT node_id FROM node_session_segments WHERE session_id = ? AND ended_at IS NULL'
      )
      .all(ID_A) as Array<{ node_id: string }>
    expect(openForA).toEqual([{ node_id: 'n-b' }])

    // Two unbound same-cwd siblings launch with pinned --session-id under the startup lock; probing
    // one claims its transcript and wakes the other synchronously without deadlock or cross-claim.
    await Promise.all([pty.start('n-c'), pty.start('n-d')])
    const freshC = spawned.get('n-c')?.launch.freshSessionId ?? ''
    const freshD = spawned.get('n-d')?.launch.freshSessionId ?? ''
    expect(freshC).not.toBe('')
    expect(freshD).not.toBe(freshC)
    writeTranscript(freshC, 'session for c')
    writeTranscript(freshD, 'session for d')
    pty.flushSessionCapture('n-c')
    expect(db.getNode('n-c')?.session_id).toBe(freshC)
    expect(db.getNode('n-d')?.session_id).toBe(freshD)
    await pty.stopAll()
  })
})

describe('Invariant 4: deterministic recovery with existing vs missing transcripts', () => {
  it('resumes the bound transcript when present, and blocks a materialized missing transcript with session_issue + one-shot parent notice', async () => {
    const { db, pty, service, transcriptDir, spawned, writeTranscript } = setup()
    writeTranscript(ID_B, 'newer sibling transcript in the same cwd')

    // n-a has ID_A.jsonl on disk -> --resume ID_A (marks segment materialized).
    await pty.start('n-a')
    expect(spawned.get('n-a')?.launch.args).toContain('--resume')
    expect(spawned.get('n-a')?.launch.args).toContain(ID_A)
    pty.flushSessionCapture('n-a')
    expect(db.getNode('n-a')?.session_id).toBe(ID_A)
    await pty.stop('n-a')
    spawned.delete('n-a')

    // Remove A's materialized transcript before restart: block launch, keep ID_A, stay stopped,
    // and never spawn a fresh --session-id process that would silently overwrite context.
    rmSync(join(transcriptDir, `${ID_A}.jsonl`))
    await pty.start('n-a')
    expect(spawned.has('n-a')).toBe(false)
    expect(db.getNode('n-a')).toMatchObject({
      session_id: ID_A,
      status: 'stopped',
      session_issue: 'missing_transcript',
    })
    pty.flushSessionCapture('n-a')
    expect(db.getNode('n-a')?.session_id).toBe(ID_A)

    // Child n-b with a missing materialized transcript notifies its parent leader exactly once.
    await pty.start('n-b')
    await pty.stop('n-b')
    rmSync(join(transcriptDir, `${ID_B}.jsonl`))
    await service.startNode('t-1', 'n-b')
    await service.startNode('t-1', 'n-b')
    expect(db.getNode('n-b')).toMatchObject({
      session_id: ID_B,
      status: 'stopped',
      session_issue: 'missing_transcript',
    })
    const notices = db
      .listMessages('t-1', 'n-a')
      .filter((m) => m.body.includes('[session_issue:missing_transcript]'))
    expect(notices).toHaveLength(1)
    expect(db.getNode('n-a')?.unread_count).toBe(1)

    // Explicit "start fresh" clears session_issue and spawns with a brand-new UUID.
    await service.setNodeSession('t-1', 'n-a', null, true)
    expect(db.getNode('n-a')?.session_issue).toBeNull()
    const args = spawned.get('n-a')?.launch.args ?? []
    expect(args).toContain('--session-id')
    expect(args).not.toContain(ID_A)
    await pty.stopAll()
  })
})
