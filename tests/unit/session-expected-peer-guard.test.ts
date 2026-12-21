import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import {
  isPeerExpectingSession,
  shouldDeferSameCwdSessionCandidate,
  toSessionPeerState,
} from '../../src/kernel/session-arbitration.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { createClaudeLineageTracker } from '../../src/kernel/session-capture/claude.ts'
import { normalizePathKey } from '../../src/kernel/session-capture/fs.ts'
import {
  createPromptSampler,
  scanGlobSessionFiles,
} from '../../src/kernel/session-capture/glob-probe.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const SESS_B_OLD = '11111111-0000-4000-8000-00000000000b'
const SESS_B_CLEAR = '88b858c2-0000-4000-8000-00000000000b'
const SESS_C = '3e0f89cc-0000-4000-8000-00000000000c'

const dirs: string[] = []
const dbs: StudioDb[] = []
const aborters: AbortController[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const ac of aborters.splice(0)) ac.abort()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const seedTask = (db: StudioDb, cwd: string) => {
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-b',
    task_id: 't-1',
    parent_id: null,
    name: 'node-b',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
    session_id: SESS_B_OLD,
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
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'secret'
  )
  const c = db.createNode({
    id: 'n-c',
    task_id: 't-1',
    parent_id: root.id,
    name: 'node-c',
    role: 'worker',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'starting',
    session_id: null,
    last_active_at: null,
    exit_code: null,
  }).node
  return { b: root, c }
}

const stubLive = (id: string, patch: Partial<LiveNode>): LiveNode =>
  ({
    nodeId: id,
    startedAt: Date.now(),
    boundSessionId: null,
    boundFile: null,
    boundAt: 0,
    hasCapturedSessionSinceStart: false,
    lastSessionSignalAt: 0,
    pendingSwitchAt: 0,
    expectedInitialSessionId: null,
    recentPrompts: [],
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    ...patch,
  }) as unknown as LiveNode

const setupClaudeHome = () => {
  const home = makeDir('studio-bugf-home-')
  const cwd = makeDir('studio-bugf-cwd-')
  const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projectDir, { recursive: true })
  return { home, cwd, projectDir }
}

const writeClaudeFile = (
  projectDir: string,
  cwd: string,
  sessionId: string,
  prompt: string | null,
  mtimeMs: number
) => {
  const file = join(projectDir, `${sessionId}.jsonl`)
  const row = prompt
    ? {
        type: 'user',
        cwd,
        sessionId,
        uuid: sessionId,
        parentUuid: null,
        message: { role: 'user', content: prompt },
      }
    : { type: 'summary', summary: 'cleared', leafUuid: SESS_B_OLD }
  writeFileSync(file, `${JSON.stringify(row)}\n`)
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
  return file
}

describe('BUG-F: peer expectedInitialSessionId reservation vs concurrent /clear', () => {
  it.each([
    { command: '/model sonnet', switches: false },
    { command: '/help', switches: false },
    { command: '/custom-alias', switches: false },
    { command: '/clear', switches: true },
    { command: '/resume', switches: true },
    { command: '/fork', switches: true },
    { command: '/compact', switches: true },
    { command: '/clear', switches: false, filenameOnly: true },
    { command: '/clear', switches: false, elapsed: 120_001 },
  ])('uses scoped evidence for a same-cwd thread after $command ($switches)', ({
    command,
    switches,
    filenameOnly,
    elapsed,
  }) => {
    const { home, cwd } = setupClaudeHome()
    const codexDir = join(home, 'sessions')
    mkdirSync(codexDir)
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { b } = seedTask(db, cwd)
    db.updateNode(b.id, { preset_id: 'codex' })
    const now = Date.now()
    const ac = new AbortController()
    aborters.push(ac)
    const bLive = stubLive(b.id, {
      abortCapture: ac,
      startedAt: now - 60_000,
      boundSessionId: SESS_B_OLD,
      boundAt: now - 60_000,
      hasCapturedSessionSinceStart: true,
      capabilities: PUBLIC_CLI_CAPABILITIES.codex,
    })
    const arbiter = new SessionBindingArbiter(db, new Map([[b.id, bLive]]), () => '', vi.fn())
    const handle = arbiter.startCapture(db.getNode(b.id)!, {
      spec: PUBLIC_CLI_CAPABILITIES.codex?.session_capture,
      brand: 'codex',
      preset: {
        id: 'codex',
        base_preset_id: null,
        command: 'codex',
        args: [],
        env: { CODEX_HOME: home },
      },
      startedAt: bLive.startedAt,
      initialSessionId: SESS_B_OLD,
      signal: ac.signal,
      getLiveRef: () => bLive,
      isActive: () => !ac.signal.aborted,
      trackModel: false,
    })!
    const noteSessionSignal = vi.fn(handle.noteSessionSignal)
    bLive.sessionCapture = { ...handle, noteSessionSignal }

    arbiter.recordSubmittedPrompt(bLive, command)
    const file = join(codexDir, `rollout-2026-12-21T08-00-00-${SESS_C}.jsonl`)
    const header = filenameOnly ? {} : { type: 'session_meta', payload: { id: SESS_C, cwd } }
    writeFileSync(file, `${JSON.stringify(header)}\n`)
    utimesSync(file, (now + 100) / 1000, (now + 100) / 1000)
    if (elapsed) vi.spyOn(Date, 'now').mockReturnValue(bLive.pendingSwitchAt + elapsed)

    expect(noteSessionSignal).toHaveBeenCalledOnce()
    handle.flushNow()
    const expectedId = switches ? SESS_C : SESS_B_OLD
    expect(db.getNode(b.id)?.session_id).toBe(expectedId)
    expect(bLive.boundSessionId).toBe(expectedId)
    if (switches || !command.startsWith('/clear')) expect(bLive.pendingSwitchAt).toBe(0)
    arbiter.stop(bLive)
  })

  it('defers and marks S_C unavailable for B while provisional/live C expects --session-id S_C', () => {
    const now = Date.now()
    const cwd = makeDir('studio-bugf-arb-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { b, c } = seedTask(db, cwd)
    const live = new Map<string, LiveNode>([
      [
        b.id,
        stubLive(b.id, {
          startedAt: now - 60_000,
          boundSessionId: SESS_B_OLD,
          boundAt: now - 60_000,
          hasCapturedSessionSinceStart: true,
          lastSessionSignalAt: now,
          pendingSwitchAt: now,
        }),
      ],
    ])
    const arbiter = new SessionBindingArbiter(
      db,
      live,
      () => '',
      () => undefined
    )
    const release = arbiter.registerProvisionalPeer({
      nodeId: c.id,
      cwd,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
      brand: 'claude',
      startedAt: now,
      boundSessionId: null,
      boundAt: now,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
      expectedInitialSessionId: SESS_C,
    })
    const isClaimed = (id: string) =>
      (
        arbiter as unknown as {
          claims: { isClaimedByOther: (nodeId: string, sessionId: string) => boolean }
        }
      ).claims.isClaimedByOther(b.id, id)

    const cLive = stubLive(c.id, { startedAt: now, expectedInitialSessionId: SESS_C })
    expect(isPeerExpectingSession(toSessionPeerState(cLive, 'claude'), SESS_C, now)).toBe(true)
    expect(
      shouldDeferSameCwdSessionCandidate(
        toSessionPeerState(live.get(b.id)!, 'claude'),
        [toSessionPeerState(cLive, 'claude')],
        { id: SESS_C, mtimeMs: now + 10, userPrompts: ['INIT[C] hello'] },
        now + 20
      )
    ).toBe(true)
    // Provisional C reserves S_C; live C continues to reserve it until bound or grace expires.
    expect(isClaimed(SESS_C)).toBe(true)
    live.set(c.id, cLive)
    expect(isClaimed(SESS_C)).toBe(true)

    // Once C binds S_C, ownership stays exclusive via boundSessionId + DB session_id.
    cLive.boundSessionId = SESS_C
    cLive.hasCapturedSessionSinceStart = true
    db.updateNode(c.id, { session_id: SESS_C })
    expect(isClaimed(SESS_C)).toBe(true)
    release()
  })

  it('lifts the expected-session reservation after the 15s grace window for an unbound peer', () => {
    const now = Date.now()
    const peer = {
      nodeId: 'n-c',
      brand: 'claude',
      startedAt: now - 16_000,
      boundSessionId: null,
      boundAt: now - 16_000,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
      expectedInitialSessionId: SESS_C,
    }
    expect(isPeerExpectingSession(peer, SESS_C, now)).toBe(false)
  })

  it('keeps deferred unevidenced batch candidates unseen so B binds its /clear file after C binds S_C', () => {
    const { cwd, projectDir } = setupClaudeHome()
    const now = Date.now()
    const bClearFile = writeClaudeFile(projectDir, cwd, SESS_B_CLEAR, null, now + 100)
    const cFile = writeClaudeFile(projectDir, cwd, SESS_C, null, now + 200)
    const bPeer = {
      nodeId: 'n-b',
      brand: 'claude',
      startedAt: now - 60_000,
      boundSessionId: SESS_B_OLD,
      boundAt: now - 60_000,
      hasCapturedSessionSinceStart: true,
      lastSessionSignalAt: now,
      pendingSwitchAt: now,
    }
    // C started 20s ago without a pinned session or prompt yet, so neither file is individually
    // excluded; both land in the same accepted batch with no evidence.
    const cPeer = {
      nodeId: 'n-c',
      brand: 'claude',
      startedAt: now - 20_000,
      boundSessionId: null as string | null,
      boundAt: now - 20_000,
      hasCapturedSessionSinceStart: false,
      lastSessionSignalAt: 0,
    }
    const seenFiles = new Map<string, number>()
    const emittedIds: string[] = []
    const makeCtx = () => ({
      brand: 'claude',
      patterns: [join(projectDir, '*.jsonl')],
      seenFiles,
      expectedInitialId: null,
      getCaptured: () => bPeer.boundSessionId,
      getBoundFile: () => null,
      claudeLineage: createClaudeLineageTracker(),
      readPrompts: createPromptSampler('claude', true),
      hooks: {
        startedAt: now - 60_000,
        cwd,
        normalizedCwd: normalizePathKey(cwd),
        isUnavailable: (id: string) => id === cPeer.boundSessionId,
        isStaleCandidate: () => false,
        shouldDeferNewSession: (
          candidate: Parameters<typeof shouldDeferSameCwdSessionCandidate>[2]
        ) => shouldDeferSameCwdSessionCandidate(bPeer, [cPeer], candidate, now + 300),
        hasResumeSignal: () => true,
        emit: (id: string) => {
          emittedIds.push(id)
          bPeer.boundSessionId = id
          return id
        },
      },
    })

    const first = scanGlobSessionFiles(makeCtx(), true)
    expect(first).toEqual({ outcome: 'deferred', sessionId: null })
    expect(emittedIds).toEqual([])
    expect(seenFiles.has(bClearFile)).toBe(false)
    expect(seenFiles.has(cFile)).toBe(false)

    // Once C binds S_C, the next poll revisits the deferred batch and claims B's /clear file.
    cPeer.boundSessionId = SESS_C
    cPeer.hasCapturedSessionSinceStart = true
    const second = scanGlobSessionFiles(makeCtx(), true)
    expect(second).toEqual({ outcome: 'emitted', sessionId: SESS_B_CLEAR })
    expect(seenFiles.get(bClearFile)).toBeGreaterThan(0)
  })

  it('never steals S_C with C-exclusive prompt in a mixed batch and binds B own /clear file', () => {
    const { home, cwd, projectDir } = setupClaudeHome()
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { b, c } = seedTask(db, cwd)
    const now = Date.now()
    const oldFile = writeClaudeFile(projectDir, cwd, SESS_B_OLD, 'old b', now - 5000)
    const bLive = stubLive(b.id, {
      startedAt: now - 60_000,
      boundSessionId: SESS_B_OLD,
      boundFile: oldFile,
      boundAt: now - 60_000,
      hasCapturedSessionSinceStart: true,
      lastSessionSignalAt: now,
      pendingSwitchAt: now,
    })
    // BUG-F repro: C was launched with --session-id S_C and INIT[C] via CLI arg (not recentPrompts).
    const cLive = stubLive(c.id, { startedAt: now, expectedInitialSessionId: SESS_C })
    const live = new Map<string, LiveNode>([
      [b.id, bLive],
      [c.id, cLive],
    ])
    const arbiter = new SessionBindingArbiter(
      db,
      live,
      () => '',
      () => undefined
    )
    const ac = new AbortController()
    aborters.push(ac)
    let liveRef: LiveNode | null = bLive
    const handle = arbiter.startCapture(db.getNode(b.id)!, {
      spec: PUBLIC_CLI_CAPABILITIES.claude?.session_capture,
      brand: 'claude',
      preset: {
        id: 'claude',
        base_preset_id: 'claude',
        command: 'claude',
        args: [],
        env: { HOME: home },
      },
      startedAt: now - 60_000,
      initialSessionId: SESS_B_OLD,
      signal: ac.signal,
      getLiveRef: () => liveRef,
      isActive: () => !ac.signal.aborted,
      trackModel: false,
    })

    writeClaudeFile(projectDir, cwd, SESS_B_CLEAR, null, now + 100)
    writeClaudeFile(projectDir, cwd, SESS_C, 'INIT[C] unique-task', now + 200)
    // S_C is reserved by C's expectedInitialSessionId; B binds only its own /clear transcript.
    expect(handle?.flushNow()).toBe(SESS_B_CLEAR)
    expect(bLive.boundSessionId).toBe(SESS_B_CLEAR)
    expect(db.getNode(c.id)?.session_id).toBeNull()
    handle?.stop(false)
    liveRef = null
  })
})
