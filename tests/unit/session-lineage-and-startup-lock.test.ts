import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { shouldDeferSameCwdSessionCandidate } from '../../src/kernel/session-arbitration.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const seedTask = (db: StudioDb, cwd: string, taskId = 't-1') => {
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: `${taskId}-root`,
    task_id: taskId,
    parent_id: null,
    name: 'boss',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: taskId,
      project_id: project.id,
      name: taskId,
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'node-secret'
  )
  const addWorker = (id: string, sessionId: string | null, status: AgentNode['status'] = 'idle') =>
    db.createNode({
      id,
      task_id: taskId,
      parent_id: root.id,
      name: id,
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd,
      status,
      session_id: sessionId,
      last_active_at: null,
      exit_code: null,
    }).node
  return { root, addWorker }
}

const writeTranscript = (dir: string, sessionId: string, tipUuid: string, prompt: string) => {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sessionId}.jsonl`)
  writeFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      sessionId,
      uuid: tipUuid,
      parentUuid: null,
      message: { role: 'user', content: prompt },
    })}\n`
  )
  return file
}

const stubLive = (id: string, patch: Partial<LiveNode>): LiveNode =>
  ({
    nodeId: id,
    startedAt: Date.now() - 60_000,
    boundSessionId: null,
    boundFile: null,
    boundAt: 0,
    hasCapturedSessionSinceStart: true,
    lastSessionSignalAt: 0,
    pendingSwitchAt: 0,
    recentPrompts: [],
    capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    ...patch,
  }) as unknown as LiveNode

describe('S8: in-PTY /resume of an idle sibling session', () => {
  it('does not wake or yield to idle B when A resumes S_B, and B refuses to steal the fork', () => {
    const cwd = makeDir('studio-s8-cwd-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { root, addWorker } = seedTask(db, cwd)
    const a = root
    const b = addWorker('n-b', 'sess-b')
    db.updateNode(a.id, { session_id: 'sess-a' })

    const fileA = writeTranscript(cwd, 'sess-a', '11111111-1111-4111-8111-111111111111', 'alpha')
    const fileB = writeTranscript(cwd, 'sess-b', '22222222-2222-4222-8222-222222222222', 'bravo')
    const forkA = writeTranscript(
      cwd,
      'sess-fork-a',
      '33333333-3333-4333-8333-333333333333',
      'follow up from a'
    )
    writeFileSync(
      forkA,
      `${JSON.stringify({ type: 'user', sessionId: 'sess-fork-a', uuid: '44444444-4444-4444-8444-444444444444', parentUuid: '22222222-2222-4222-8222-222222222222', message: { role: 'user', content: 'follow up from a' } })}\n`,
      { flag: 'a' }
    )

    const now = Date.now()
    const wakeB = vi.fn()
    const live = new Map<string, LiveNode>([
      [
        a.id,
        stubLive(a.id, {
          boundSessionId: 'sess-a',
          boundFile: fileA,
          lastSessionSignalAt: now - 500,
          pendingSwitchAt: now - 500,
          recentPrompts: [{ text: 'follow up from a', submittedAt: now - 300 }],
        }),
      ],
      [
        b.id,
        stubLive(b.id, {
          boundSessionId: 'sess-b',
          boundFile: fileB,
          sessionCapture: { flushNow: wakeB } as unknown as LiveNode['sessionCapture'],
        }),
      ],
    ])
    const arbiter = new SessionBindingArbiter(
      db,
      live,
      () => '',
      () => undefined
    )
    const internal = arbiter as unknown as {
      inspectPeerLineage: (id: string, cwd: string, file: string) => { peerLineageMatch: boolean }
      shouldDeferSessionCandidate: (
        id: string,
        cwd: string,
        c: { id: string; mtimeMs: number; lineageMatch?: boolean; userPrompts?: string[] }
      ) => boolean
    }

    expect(internal.inspectPeerLineage(a.id, cwd, forkA).peerLineageMatch).toBe(false)
    expect(wakeB).not.toHaveBeenCalled()
    expect(
      internal.shouldDeferSessionCandidate(a.id, cwd, {
        id: 'sess-fork-a',
        mtimeMs: now,
        userPrompts: ['follow up from a'],
      })
    ).toBe(false)

    // Even though forkA continues B's own boundFile, settled B has no continuation signal and defers.
    expect(
      internal.shouldDeferSessionCandidate(b.id, cwd, {
        id: 'sess-fork-a',
        mtimeMs: now,
        lineageMatch: true,
        userPrompts: ['follow up from a'],
      })
    ).toBe(true)
    expect(fileB).toBeTruthy()
  })
})

describe('S1: shared-tip startup-resume siblings & pinned parallel startup', () => {
  const makeResuming = (nodeId: string, sessionId: string, startedAt: number, prompt?: string) => ({
    nodeId,
    brand: 'claude',
    startedAt,
    boundSessionId: sessionId,
    boundAt: startedAt,
    hasCapturedSessionSinceStart: false,
    lastSessionSignalAt: 0,
    recentPrompts: prompt ? [{ text: prompt, submittedAt: startedAt + 300 }] : [],
  })

  it('lets shared-tip startup siblings bind by exclusive prompt instead of mutually vetoing on lineage', () => {
    const t0 = 1_000_000
    const c1 = makeResuming('n-c1', 'sess-1', t0, 'task for c1')
    const c2 = makeResuming('n-c2', 'sess-2', t0, 'task for c2')
    const fork1 = {
      id: 'fork-1',
      mtimeMs: t0 + 500,
      lineageMatch: true,
      userPrompts: ['task for c1'],
    }
    const fork2 = {
      id: 'fork-2',
      mtimeMs: t0 + 600,
      lineageMatch: true,
      userPrompts: ['task for c2'],
    }

    expect(shouldDeferSameCwdSessionCandidate(c1, [c2], fork1, t0 + 700)).toBe(false)
    expect(shouldDeferSameCwdSessionCandidate(c1, [c2], fork2, t0 + 700)).toBe(true)
    expect(shouldDeferSameCwdSessionCandidate(c2, [c1], fork2, t0 + 700)).toBe(false)
    expect(shouldDeferSameCwdSessionCandidate(c2, [c1], fork1, t0 + 700)).toBe(true)
  })

  it('breaks symmetric auto-continue ties by nodeId after the 8s bind window without deadlocking', () => {
    const t0 = 1_000_000
    const auto = { text: 'continue', submittedAt: t0 + 200, autoRecovery: true }
    const c1 = { ...makeResuming('n-c1', 'sess-1', t0), recentPrompts: [auto] }
    const c2 = { ...makeResuming('n-c2', 'sess-2', t0), recentPrompts: [auto] }
    const fork = { id: 'fork-1', mtimeMs: t0 + 500, lineageMatch: true, userPrompts: ['continue'] }

    expect(shouldDeferSameCwdSessionCandidate(c1, [c2], fork, t0 + 5000)).toBe(true)
    expect(shouldDeferSameCwdSessionCandidate(c2, [c1], fork, t0 + 5000)).toBe(true)

    expect(shouldDeferSameCwdSessionCandidate(c1, [c2], fork, t0 + 8500)).toBe(false)
    expect(shouldDeferSameCwdSessionCandidate(c2, [c1], fork, t0 + 8500)).toBe(true)
    const boundC1 = { ...c1, boundSessionId: 'fork-1', hasCapturedSessionSinceStart: true }
    expect(
      shouldDeferSameCwdSessionCandidate(c2, [boundC1], { ...fork, id: 'fork-2' }, t0 + 8600)
    ).toBe(false)
  })

  it('claims promptless, lineage-less forks in nodeId order after the bind window (C9 fallback)', () => {
    const t0 = 1_000_000
    const c1 = makeResuming('n-c1', 'sess-1', t0)
    const c2 = makeResuming('n-c2', 'sess-2', t0)
    const fork = { id: 'fork-1', mtimeMs: t0 + 500, userPrompts: [] }

    expect(shouldDeferSameCwdSessionCandidate(c1, [c2], fork, t0 + 5000)).toBe(true)
    expect(shouldDeferSameCwdSessionCandidate(c1, [c2], fork, t0 + 8500)).toBe(false)
    expect(shouldDeferSameCwdSessionCandidate(c2, [c1], fork, t0 + 8500)).toBe(true)

    // While a fresh peer is waiting on its own /clear transcript, do not steal it.
    const freshPeer = {
      ...makeResuming('n-fresh', '', t0 + 7000),
      boundSessionId: null,
      lastPromptSubmitAt: t0 + 8000,
    }
    expect(shouldDeferSameCwdSessionCandidate(c1, [freshPeer], fork, t0 + 8500)).toBe(true)
  })

  it('starts 10 same-cwd pinned --resume nodes in parallel without serializing on the 8s lock', async () => {
    const home = makeDir('studio-s1-home-')
    vi.stubEnv('HOME', home)
    const cwd = makeDir('studio-s1-cwd-')
    const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(projectDir, { recursive: true })
    for (const id of ['sess-root', ...Array.from({ length: 9 }, (_, i) => `sess-w${i}`)]) {
      writeFileSync(join(projectDir, `${id}.jsonl`), '{}\n')
    }
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { root, addWorker } = seedTask(db, cwd)
    db.updateNode(root.id, { session_id: 'sess-root', status: 'starting' })
    const nodes = [db.getNode(root.id)!]
    for (let i = 0; i < 9; i++) {
      nodes.push(addWorker(`n-w${i}`, `sess-w${i}`, 'starting'))
    }

    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    let activeSpawns = 0
    let maxConcurrentSpawns = 0
    let nextPid = 900000
    ;(pty as unknown as { processes: unknown }).processes = {
      spawn: vi.fn(async () => {
        activeSpawns += 1
        maxConcurrentSpawns = Math.max(maxConcurrentSpawns, activeSpawns)
        await new Promise((r) => setTimeout(r, 20))
        activeSpawns -= 1
        return {
          pid: nextPid++,
          cols: 80,
          rows: 24,
          write: () => undefined,
          resize: () => undefined,
          kill: () => undefined,
          onData: () => ({ dispose: () => undefined }),
          onExit: () => ({ dispose: () => undefined }),
        } as unknown as IPty
      }),
      killOrphan: () => undefined,
      stop: async () => undefined,
    }

    const began = Date.now()
    await Promise.all(nodes.map((node) => pty.start(node.id)))
    const elapsed = Date.now() - began
    expect(pty.liveNodes.size).toBe(10)
    expect(maxConcurrentSpawns).toBeGreaterThan(1)
    expect(elapsed).toBeLessThan(3000)
    for (const node of nodes) {
      expect(pty.liveNodes.get(node.id)?.pinnedInitialSession).toBe(true)
    }
    await pty.stopAll({ graceful: false, waitMs: 10 })
  })
})
