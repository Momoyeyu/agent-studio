import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { SessionBindingArbiter } from '../../src/kernel/session-binding.ts'
import { createClaudeLineageTracker } from '../../src/kernel/session-capture/claude.ts'
import { normalizePathKey } from '../../src/kernel/session-capture/fs.ts'
import {
  chatFileMatchesProject,
  projectDirNamesForCwd,
} from '../../src/kernel/session-capture/gemini.ts'
import { inspectSessionFile } from '../../src/kernel/session-capture/glob-probe.ts'
import { startSessionCapture } from '../../src/kernel/session-capture.ts'
import { launchPinsSession } from '../../src/kernel/session-startup-lock.ts'
import { quoteCommandArg } from '../../src/shared/command-tokens.ts'
import { commandPinsSessionId } from '../../src/shared/handoff-command.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../src/shared/types.ts'

const dbs: StudioDb[] = []
const dirs: string[] = []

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

const jsonl = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`

const makePreset = (id: string, home: string): CommandPreset => ({
  id,
  base_preset_id: id,
  display_name: id,
  command: id,
  args: [],
  env: { HOME: home },
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
})

const seedTask = (db: StudioDb, cwd: string, taskId = 't-1') => {
  const project = db.createProject({ name: `p-${taskId}`, root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: `root-${taskId}`,
    task_id: taskId,
    parent_id: null,
    name: 'root',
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
    'auth'
  )
  return {
    root,
    addNode: (id: string, overrides: Partial<AgentNode> = {}) =>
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
        status: 'idle',
        session_id: null,
        last_active_at: null,
        exit_code: null,
        ...overrides,
      }).node,
  }
}

describe('active session unique index & conditional claims', () => {
  it('migrates legacy duplicate active session_ids without nulling victims: earliest owner stays active, duplicates enter owner_conflict', () => {
    const dir = makeDir('studio-dedup-')
    const dbPath = join(dir, 'studio.db')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL,
        role TEXT NOT NULL, emoji TEXT, preset_id TEXT NOT NULL, model TEXT,
        detected_model TEXT, detected_model_source TEXT, mode TEXT NOT NULL DEFAULT 'default',
        startup_command TEXT, cwd TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'stopped',
        session_id TEXT, sort_order INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0,
        last_active_at INTEGER, exit_code INTEGER, auth_token TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO nodes (id, task_id, name, role, preset_id, cwd, status, session_id, detected_model, detected_model_source, auth_token, created_at, updated_at)
      VALUES
        ('older', 't', 'older', 'leader', 'claude', '/w', 'running', 'sess-dup', 'claude-sonnet-4-6', 'session', 'x', 50, 100),
        ('newer', 't', 'newer', 'worker', 'claude', '/w', 'idle', 'sess-dup', 'claude-sonnet-4-6', 'session', 'x', 100, 200),
        ('stopped-dup', 't', 'stopped-dup', 'worker', 'claude', '/w', 'stopped', 'sess-dup', NULL, NULL, 'x', 100, 50);
    `)
    raw.close()

    const db = new StudioDb(dbPath)
    dbs.push(db)
    expect(db.getNode('older')).toMatchObject({
      session_id: 'sess-dup',
      status: 'running',
      session_issue: null,
    })
    expect(db.getNode('newer')).toMatchObject({
      session_id: 'sess-dup',
      status: 'stopped',
      session_issue: 'owner_conflict',
    })
    // Stopped nodes keep their historical pointer without violating the partial index.
    expect(db.getNode('stopped-dup')?.session_id).toBe('sess-dup')

    const stolen = claimNodeSession(db, 'newer', 'sess-dup')
    expect(stolen).toEqual({ ok: false, reason: 'claimed', holder: { id: 'older', name: 'older' } })
    expect(db.getNode('newer')?.session_id).toBe('sess-dup')

    // Activating a stopped node whose session_id is held by another node blocks activation and
    // preserves session_id so the victim never degrades into an unbound mtime thief.
    db.updateNode('stopped-dup', { status: 'starting' })
    expect(db.getNode('stopped-dup')).toMatchObject({
      session_id: 'sess-dup',
      status: 'stopped',
      session_issue: 'owner_conflict',
    })
  })

  it('sanitizes active node creation and refuses in-place resume onto another active node session', () => {
    const cwd = makeDir('studio-claim-cwd-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { addNode } = seedTask(db, cwd)
    addNode('owner', { session_id: 'sess-owned', status: 'running' })
    addNode('late-insert', { session_id: 'sess-owned', status: 'idle' })
    expect(db.getNode('owner')?.session_id).toBe('sess-owned')
    expect(db.getNode('late-insert')?.session_id).toBeNull()

    expect(claimNodeSession(db, 'late-insert', 'sess-owned')).toMatchObject({
      ok: false,
      reason: 'claimed',
      holder: { id: 'owner' },
    })
    expect(claimNodeSession(db, 'late-insert', 'sess-free')).toEqual({ ok: true, changed: true })
    expect(db.getNode('late-insert')?.session_id).toBe('sess-free')
  })
})

describe('Claude sibling --resume lineage isolation', () => {
  const U0 = '00000000-0000-4000-8000-000000000000'
  const U1 = '11111111-1111-4111-8111-111111111111'
  const U2 = '22222222-2222-4222-8222-222222222222'
  const U3B = 'bbbbbbbb-3333-4333-8333-333333333333'
  const U3C = 'cccccccc-3333-4333-8333-333333333333'
  const U4 = '44444444-4444-4444-8444-444444444444'
  const SESS_A = 'aaaaaaaa-0000-4000-8000-00000000000a'
  const SESS_B = 'bbbbbbbb-0000-4000-8000-00000000000b'
  const SESS_C = 'cccccccc-0000-4000-8000-00000000000c'
  const SESS_D = 'dddddddd-0000-4000-8000-00000000000d'

  const setupClaudeTree = () => {
    const home = makeDir('studio-claude-home-')
    const cwd = makeDir('studio-claude-cwd-')
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const projectDir = join(home, '.claude', 'projects', slug)
    mkdirSync(projectDir, { recursive: true })
    const write = (id: string, rows: unknown[]) => {
      const file = join(projectDir, `${id}.jsonl`)
      writeFileSync(file, jsonl(rows))
      return file
    }
    // Shared ancestor history includes a compact summary(U0) that every sibling inherits;
    // an already-shared summary must not count as evidence that one sibling continues another.
    const baseRows = [
      {
        type: 'user',
        cwd,
        sessionId: SESS_A,
        uuid: U0,
        parentUuid: null,
        message: { role: 'user', content: 'before shared compact' },
      },
      { type: 'summary', summary: 'shared ancestor compact', leafUuid: U0 },
      {
        type: 'user',
        cwd,
        sessionId: SESS_A,
        uuid: U1,
        parentUuid: null,
        message: { role: 'user', content: 'shared root' },
      },
      {
        type: 'assistant',
        cwd,
        sessionId: SESS_A,
        uuid: U2,
        parentUuid: U1,
        message: { role: 'assistant', content: 'shared reply' },
      },
    ]
    const fileA = write(SESS_A, baseRows)
    // Two sibling forks: both copy A then branch at U2 with distinct tips.
    const fileB = write(SESS_B, [
      ...baseRows.map((r) => ({ ...r, sessionId: SESS_B })),
      {
        type: 'user',
        cwd,
        sessionId: SESS_B,
        uuid: U3B,
        parentUuid: U2,
        message: { role: 'user', content: 'branch b' },
      },
    ])
    const fileC = write(SESS_C, [
      ...baseRows.map((r) => ({ ...r, sessionId: SESS_C })),
      {
        type: 'user',
        cwd,
        sessionId: SESS_C,
        uuid: U3C,
        parentUuid: U2,
        message: { role: 'user', content: 'branch c' },
      },
    ])
    // B compacts into D: summary points to B's tip U3B.
    const fileD = write(SESS_D, [
      { type: 'summary', summary: 'compact of b', leafUuid: U3B },
      {
        type: 'user',
        cwd,
        sessionId: SESS_D,
        uuid: U4,
        parentUuid: null,
        logicalParentUuid: U3B,
        message: { role: 'user', content: 'after compact b' },
      },
    ])
    return { home, cwd, fileA, fileB, fileC, fileD }
  }

  it('rejects diverged siblings sharing rootUuid and early history while accepting direct continuations and compact summaries', () => {
    const { cwd, fileA, fileB, fileC, fileD } = setupClaudeTree()
    const tracker = createClaudeLineageTracker()
    const cwdKey = normalizePathKey(cwd)
    expect(tracker.matches(fileA, fileB, cwdKey)).toBe(true)
    expect(tracker.matches(fileA, fileC, cwdKey)).toBe(true)
    expect(tracker.matches(fileB, fileC, cwdKey)).toBe(false)
    expect(tracker.matches(fileC, fileB, cwdKey)).toBe(false)
    expect(tracker.matches(fileB, fileD, cwdKey)).toBe(true)
    expect(tracker.matches(fileC, fileD, cwdKey)).toBe(false)
  })

  it('keeps lineage tip when the trailing tool-result record exceeds 128KB (C9)', () => {
    const home = makeDir('studio-c9-home-')
    const cwd = makeDir('studio-c9-cwd-')
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const projectDir = join(home, '.claude', 'projects', slug)
    mkdirSync(projectDir, { recursive: true })
    const oversizedTip = '99999999-9999-4999-8999-999999999999'
    const oldRows = [
      {
        type: 'user',
        cwd,
        sessionId: SESS_A,
        uuid: U1,
        parentUuid: null,
        message: { role: 'user', content: 'run big command' },
      },
      {
        type: 'user',
        cwd,
        sessionId: SESS_A,
        uuid: oversizedTip,
        parentUuid: U1,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', content: 'x'.repeat(128 * 1024) }],
        },
      },
    ]
    const boundFile = join(projectDir, `${SESS_A}.jsonl`)
    writeFileSync(boundFile, jsonl(oldRows))
    const forkFile = join(projectDir, `${SESS_B}.jsonl`)
    writeFileSync(
      forkFile,
      jsonl([
        ...oldRows.map((r) => ({ ...r, sessionId: SESS_B })),
        {
          type: 'user',
          cwd,
          sessionId: SESS_B,
          uuid: U4,
          parentUuid: oversizedTip,
          message: { role: 'user', content: 'continue' },
        },
      ])
    )
    const tracker = createClaudeLineageTracker()
    expect(tracker.matches(boundFile, forkFile, normalizePathKey(cwd))).toBe(true)
  })

  it('defers a candidate that continues a same-cwd peer boundFile and wakes that peer to flush', () => {
    const { home, cwd, fileB, fileD } = setupClaudeTree()
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { root, addNode } = seedTask(db, cwd)
    db.updateNode(root.id, { session_id: SESS_B })
    const sibling = addNode('n-sibling', { session_id: SESS_C })
    const live = new Map<string, LiveNode>()
    const peerFlush = vi.fn()
    live.set(root.id, {
      nodeId: root.id,
      boundSessionId: SESS_B,
      boundFile: fileB,
      expectedInitialSessionId: null,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
      sessionCapture: { flushNow: peerFlush },
    } as unknown as LiveNode)
    live.set(sibling.id, {
      nodeId: sibling.id,
      boundSessionId: SESS_C,
      boundFile: null,
      expectedInitialSessionId: null,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    } as unknown as LiveNode)
    const arbiter = new SessionBindingArbiter(
      db,
      live,
      () => '',
      () => undefined
    )
    const defer = (
      arbiter as unknown as {
        shouldDeferSessionCandidate: (
          id: string,
          cwd: string,
          c: { id: string; mtimeMs: number; file?: string }
        ) => boolean
      }
    ).shouldDeferSessionCandidate.bind(arbiter)
    // fileD continues peer root's fileB: sibling must defer even though it shares no prompt, and peer wakes.
    const candidate = { id: SESS_D, mtimeMs: Date.now(), file: fileD, peerLineageMatch: true }
    expect(defer(sibling.id, cwd, candidate)).toBe(true)
    const matched = (
      arbiter as unknown as {
        inspectPeerLineage: (id: string, cwd: string, file: string) => { peerLineageMatch: boolean }
      }
    ).inspectPeerLineage(sibling.id, cwd, fileD).peerLineageMatch
    expect(matched).toBe(true)
    expect(peerFlush).toHaveBeenCalledTimes(1)
    expect(home).toBeTruthy()
  })
})

describe('stdout resume hints never hijack sessions', () => {
  const OWN_ID = '10101010-1010-4010-8010-101010101010'
  const FOREIGN_CWD_ID = '20202020-2020-4020-8020-202020202020'
  const PEER_ID = '30303030-3030-4030-8030-303030303030'

  it('ignores codex resume banners from other cwds or same-cwd peers, whether bound or unbound', () => {
    const home = makeDir('studio-codex-home-')
    const cwd = makeDir('studio-codex-cwd-')
    const otherCwd = makeDir('studio-codex-other-')
    const rolloutDir = join(home, '.codex', 'sessions', '2026', '12', '13')
    mkdirSync(rolloutDir, { recursive: true })
    const writeRollout = (id: string, rolloutCwd: string) => {
      const file = join(rolloutDir, `rollout-2026-12-13T10-00-00-${id}.jsonl`)
      writeFileSync(
        file,
        jsonl([{ type: 'session_meta', payload: { id, cwd: rolloutCwd, source: 'cli' } }])
      )
      utimesSync(file, Date.now() / 1000 + 1, Date.now() / 1000 + 1)
    }
    writeRollout(FOREIGN_CWD_ID, otherCwd)
    writeRollout(PEER_ID, cwd)
    const stdout = [
      `To continue this session, run: codex resume ${FOREIGN_CWD_ID}`,
      `To continue this session, run: codex resume ${PEER_ID}`,
      '',
    ].join('\n')

    for (const initialSessionId of [null, OWN_ID]) {
      const emitted: string[] = []
      const controller = new AbortController()
      const handle = startSessionCapture({
        spec: PUBLIC_CLI_CAPABILITIES.codex?.session_capture,
        brand: 'codex',
        preset: makePreset('codex', home),
        cwd,
        startedAt: Date.now(),
        initialSessionId,
        getOutput: () => stdout,
        signal: controller.signal,
        isSessionClaimed: (id) => id === PEER_ID,
        shouldDeferNewSession: (candidate) => candidate.source === 'stdout',
        onCapture: (id) => emitted.push(id),
      })
      try {
        expect(handle.flushNow()).toBe(initialSessionId)
        expect(emitted).toEqual([])
      } finally {
        handle.stop(false)
      }
    }
  })
})

describe('BUG-C launch command pinning & startup lock', () => {
  it('treats bare -c/--continue, shell chains, and interpreters as unpinned; accepts explicit matching --resume/--session-id', () => {
    const id = 'sess-1'
    const uuid = '55555555-5555-4555-8555-555555555555'
    expect(commandPinsSessionId('claude -c', id)).toBe(false)
    expect(commandPinsSessionId('claude --continue', id)).toBe(false)
    expect(commandPinsSessionId('codex resume --last', id)).toBe(false)
    expect(commandPinsSessionId(`sh -c "claude --resume ${id}"`, id)).toBe(false)
    expect(commandPinsSessionId(`claude --resume ${id} && echo ok`, id)).toBe(false)
    expect(commandPinsSessionId(`python3 -c "run('${id}')"`, id)).toBe(false)
    expect(commandPinsSessionId(`claude --resume ${id}`, id)).toBe(true)
    expect(commandPinsSessionId(`claude --session-id ${uuid}`, uuid)).toBe(true)
    expect(commandPinsSessionId('claude --session-id not-a-uuid', 'not-a-uuid')).toBe(false)
    expect(commandPinsSessionId('claude --resume other-id', id)).toBe(false)
    const winNode = 'C:\\Program Files\\nodejs\\node.exe'
    expect(commandPinsSessionId(`${quoteCommandArg(winNode)} wrapper.mjs --resume ${id}`, id)).toBe(
      false
    )
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const cwd = makeDir('studio-bugc-win-')
    const { root } = seedTask(db, cwd, 't-win')
    db.upsertPreset({
      id: 'node-claude',
      base_preset_id: 'claude',
      display_name: 'Node wrapper',
      command: winNode,
      args: ['wrapper.mjs'],
    })
    const wrapped = { ...root, preset_id: 'node-claude', session_id: id }
    const launch = buildNodeLaunch(db, wrapped, { resume: true })
    expect(launchPinsSession(db, wrapped, id, launch)).toBe(false)
  })

  it('rewrites preset and simple-command bare -c/--continue to --resume <id>, and locks when unpinned', () => {
    const cwd = makeDir('studio-bugc-cwd-')
    const otherCwd = makeDir('studio-bugc-other-')
    const configDir = makeDir('studio-bugc-claude-')
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
    const transcriptDir = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(transcriptDir, { recursive: true })
    writeFileSync(join(transcriptDir, 'sess-root.jsonl'), '')
    writeFileSync(join(transcriptDir, 'sess-peer.jsonl'), '')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { root, addNode } = seedTask(db, cwd, 't-a')
    db.updateNode(root.id, { session_id: 'sess-root' })
    const peer = addNode('n-peer', { session_id: 'sess-peer', status: 'idle' })
    const live = new Map<string, LiveNode>()
    live.set(peer.id, {
      nodeId: peer.id,
      boundSessionId: 'sess-peer',
      expectedInitialSessionId: null,
      capabilities: PUBLIC_CLI_CAPABILITIES.claude ?? null,
    } as unknown as LiveNode)
    const arbiter = new SessionBindingArbiter(
      db,
      live,
      () => '',
      () => undefined
    )

    db.upsertPreset({
      id: 'claude-cont',
      base_preset_id: 'claude',
      display_name: 'Claude continue',
      command: 'claude',
      args: ['--continue'],
    })
    const presetNode = { ...root, preset_id: 'claude-cont', session_id: 'sess-root' }
    const presetLaunch = buildNodeLaunch(db, presetNode, { resume: true })
    expect(presetLaunch.args).not.toContain('-c')
    expect(presetLaunch.args).not.toContain('--continue')
    expect(presetLaunch.args).toEqual(expect.arrayContaining(['--resume', 'sess-root']))
    expect(arbiter.needsSameCwdStartupLock(presetNode, presetLaunch)).toBe(false)

    const customBare = { ...root, session_id: 'sess-root', startup_command: 'claude -c' }
    const customLaunch = buildNodeLaunch(db, customBare, { resume: true })
    expect(customLaunch.args.at(-1)).toBe('claude --resume sess-root')
    expect(arbiter.needsSameCwdStartupLock(customBare, customLaunch)).toBe(false)

    // Without a known session_id, bare `-c` still resolves "latest in cwd" and must serialize.
    const unpinned = { ...root, session_id: null, startup_command: 'claude -c' }
    const unpinnedLaunch = buildNodeLaunch(db, unpinned, { resume: true })
    expect(arbiter.needsSameCwdStartupLock(unpinned, unpinnedLaunch)).toBe(true)

    // A peer in ANOTHER task sharing the same cwd without a pinned session must also hold the lock.
    const other = seedTask(db, otherCwd, 't-b')
    other.addNode('n-cross-task', { cwd, session_id: null, status: 'running' })
    expect(arbiter.needsSameCwdStartupLock(presetNode, presetLaunch)).toBe(true)
  })
})

describe('BUG-E recovery continue incarnation guard', () => {
  it('refuses to send recovery continue to a replaced or missing incarnation', async () => {
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    expect(await pty.sendRecoveryContinue('missing-node', 1)).toBe(false)
    const submitPromptNow = vi.fn(async () => ({ blockedBy: null }))
    ;(pty as unknown as { liveNodes: Map<string, LiveNode> }).liveNodes.set('n-1', {
      nodeId: 'n-1',
      incarnation: 7,
      userStopped: false,
      disposed: false,
      writer: {
        enqueue: <T>(fn: () => Promise<T>) => fn(),
        submitPromptNow,
      },
    } as unknown as LiveNode)
    expect(await pty.sendRecoveryContinue('n-1', 6)).toBe(false)
    expect(submitPromptNow).not.toHaveBeenCalled()
    expect(await pty.sendRecoveryContinue('n-1', 7)).toBe(true)
    expect(submitPromptNow).toHaveBeenCalledTimes(1)
  })
})

describe('BUG-H: Gemini/Qwen project directory hashes with mixed-case or symlinked cwd', () => {
  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
  const writeChat = (home: string, segments: string[], fileName: string, sessionId: string) => {
    const dir = join(home, ...segments)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, fileName)
    writeFileSync(file, jsonl([{ sessionId, messages: [] }]))
    return file
  }

  it('matches mixed-case Windows cwd hashes via rawCwd while rejecting foreign project hashes', () => {
    const home = makeDir('studio-bugh-home-')
    const cwd = 'C:\\Users\\ASUS\\proj'
    // On Windows normalizePathKey lowercases the drive path; simulate that exact key on POSIX too.
    const normalizedCwd = process.platform === 'win32' ? normalizePathKey(cwd) : cwd.toLowerCase()
    const ownHash = sha256(cwd)
    const foreignHash = sha256('C:\\Users\\ASUS\\other')
    const ownId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const foreignId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const geminiChat = writeChat(
      home,
      ['.gemini', 'tmp', ownHash, 'chats'],
      `session-1700000000000-${ownId.slice(0, 8)}.jsonl`,
      ownId
    )
    const foreignChat = writeChat(
      home,
      ['.gemini', 'tmp', foreignHash, 'chats'],
      `session-1700000001000-${foreignId.slice(0, 8)}.jsonl`,
      foreignId
    )
    const qwenChat = writeChat(
      home,
      ['.qwen', 'projects', 'C--Users-ASUS-proj', 'chats'],
      `${ownId}.jsonl`,
      ownId
    )

    // Pre-fix: hashing only the lowercased normalizedCwd misses the mixed-case project directory.
    expect(
      chatFileMatchesProject(geminiChat, { cwd: null, projectHash: ownHash }, normalizedCwd)
    ).toBe(false)
    expect(inspectSessionFile('gemini', geminiChat, normalizedCwd)).toEqual({ kind: 'skip' })

    expect(
      chatFileMatchesProject(geminiChat, { cwd: null, projectHash: ownHash }, normalizedCwd, cwd)
    ).toBe(true)
    expect(
      chatFileMatchesProject(geminiChat, { cwd: null, projectHash: null }, normalizedCwd, cwd)
    ).toBe(true)
    expect(inspectSessionFile('gemini', geminiChat, normalizedCwd, cwd)).toEqual({
      kind: 'candidate',
      id: ownId,
      parentId: null,
    })
    expect(inspectSessionFile('qwen', qwenChat, normalizedCwd, cwd)).toEqual({
      kind: 'candidate',
      id: ownId,
      parentId: null,
    })
    expect(
      chatFileMatchesProject(
        foreignChat,
        { cwd: null, projectHash: foreignHash },
        normalizedCwd,
        cwd
      )
    ).toBe(false)
    expect(inspectSessionFile('gemini', foreignChat, normalizedCwd, cwd)).toEqual({ kind: 'skip' })
  })

  it('includes the realpath variant when cwd is reached through a symlink', () => {
    if (process.platform === 'win32') return
    const home = makeDir('studio-bugh-sym-home-')
    const realCwd = makeDir('studio-bugh-real-cwd-')
    const linkParent = makeDir('studio-bugh-link-parent-')
    const linkCwd = join(linkParent, 'workspace-link')
    symlinkSync(realCwd, linkCwd, 'dir')

    // Inside the CLI, process.cwd() reports the resolved realpath rather than the symlink.
    const realHash = sha256(realCwd)
    const sessionId = 'cccccccc-3333-4333-8333-333333333333'
    const file = writeChat(
      home,
      ['.gemini', 'tmp', realHash, 'chats'],
      `session-1700000000000-${sessionId.slice(0, 8)}.jsonl`,
      sessionId
    )
    expect(projectDirNamesForCwd(linkCwd).has(realHash)).toBe(true)
    expect(
      chatFileMatchesProject(
        file,
        { cwd: null, projectHash: null },
        normalizePathKey(linkCwd),
        linkCwd
      )
    ).toBe(true)
  })

  it('captures Gemini /clear, Gemini cold-start, and Qwen mixed-case slug via startSessionCapture', () => {
    const home = makeDir('studio-bugh-e2e-home-')
    const cwd = 'D:\\_qa_v050\\CaseMixProj'
    const now = Date.now()
    const geminiHash = sha256(cwd)
    const foreignHash = sha256('D:\\_qa_v050\\OtherProj')
    const qwenSlug = 'D---qa-v050-CaseMixProj'
    const foreignSlug = 'D---qa-v050-OtherProj'
    const ids = {
      geminiCold: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      geminiOld: '22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      geminiClear: '33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      foreignGemini: '44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      qwenCold: '55555555-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      qwenClear: '66666666-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      foreignQwen: '77777777-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }
    const writeAt = (file: string, offsetMs: number) => {
      utimesSync(file, (now + offsetMs) / 1000, (now + offsetMs) / 1000)
      return file
    }
    const geminiFile = (hash: string, id: string, offsetMs: number) =>
      writeAt(
        writeChat(
          home,
          ['.gemini', 'tmp', hash, 'chats'],
          `session-${now + offsetMs}-${id.slice(0, 8)}.jsonl`,
          id
        ),
        offsetMs
      )
    const qwenFile = (slug: string, id: string, offsetMs: number) =>
      writeAt(writeChat(home, ['.qwen', 'projects', slug, 'chats'], `${id}.jsonl`, id), offsetMs)
    const probe = (brand: 'gemini' | 'qwen', initialSessionId: string | null) => {
      const ac = new AbortController()
      const emitted: string[] = []
      const handle = startSessionCapture({
        spec: PUBLIC_CLI_CAPABILITIES[brand]?.session_capture,
        brand,
        preset: makePreset(brand, home),
        cwd,
        startedAt: now,
        initialSessionId,
        getOutput: () => '',
        signal: ac.signal,
        onCapture: (id) => emitted.push(id),
      })
      return {
        handle,
        emitted,
        close: () => {
          handle.stop(false)
          ac.abort()
        },
      }
    }

    // 1. Gemini cold start without --session-id: bind the self-generated UUID, not the foreign hash.
    geminiFile(foreignHash, ids.foreignGemini, 100)
    const cold = probe('gemini', null)
    try {
      geminiFile(geminiHash, ids.geminiCold, 200)
      expect(cold.handle.flushNow()).toBe(ids.geminiCold)
      expect(cold.emitted).toEqual([ids.geminiCold])
    } finally {
      cold.close()
    }

    // 2. Gemini /clear: a new chat file in the same mixed-case hash dir replaces the old session.
    geminiFile(geminiHash, ids.geminiOld, 300)
    const cleared = probe('gemini', ids.geminiOld)
    try {
      geminiFile(geminiHash, ids.geminiClear, 500)
      geminiFile(foreignHash, ids.foreignGemini, 600)
      cleared.handle.noteSessionSignal()
      expect(cleared.handle.flushNow()).toBe(ids.geminiClear)
      expect(cleared.emitted).toEqual([ids.geminiClear])
    } finally {
      cleared.close()
    }

    // 3. Qwen mixed-case slug: bind cold-start and /clear chats while ignoring foreign slugs.
    qwenFile(foreignSlug, ids.foreignQwen, 700)
    const qwen = probe('qwen', null)
    try {
      qwenFile(qwenSlug, ids.qwenCold, 800)
      expect(qwen.handle.flushNow()).toBe(ids.qwenCold)
      qwenFile(qwenSlug, ids.qwenClear, 900)
      qwenFile(foreignSlug, ids.foreignQwen, 1000)
      qwen.handle.noteSessionSignal()
      expect(qwen.handle.flushNow()).toBe(ids.qwenClear)
      expect(qwen.emitted).toEqual([ids.qwenCold, ids.qwenClear])
    } finally {
      qwen.close()
    }
  })
})
