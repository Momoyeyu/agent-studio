import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import {
  buildLaunchWithTranscriptGuard,
  hasSessionTranscriptOnDisk,
} from '../../src/kernel/session-resume-guard.ts'
import type { AgentNode, CommandPreset } from '../../src/shared/types.ts'

const dbs: StudioDb[] = []
const dirs: string[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDb = () => {
  const db = new StudioDb(':memory:')
  dbs.push(db)
  return db
}

const addPreset = (
  db: StudioDb,
  id: string,
  basePresetId: string,
  command: string,
  env: Record<string, string> = {},
  args: string[] = []
): CommandPreset =>
  db.upsertPreset({
    id,
    base_preset_id: basePresetId,
    display_name: id,
    command,
    args,
    env,
  })

const seedNode = (db: StudioDb, cwd: string, overrides: Partial<AgentNode> = {}): AgentNode => {
  const project = db.createProject({ name: 'p', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'root',
    role: 'leader',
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
    created_at: now,
    updated_at: now,
    ...overrides,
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
    'auth'
  )
  return db.getNode(root.id)!
}

const claudeSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-')

const writeClaudeTranscript = (root: string, cwd: string, sessionId: string, configDir = false) => {
  const dir = configDir
    ? join(root, 'projects', claudeSlug(cwd))
    : join(root, '.claude', 'projects', claudeSlug(cwd))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), '{"type":"summary"}\n')
}

describe('session resume guard (unmaterialized pinned session_id)', () => {
  it('does NOT pass --resume when a pinned Claude session_id has no transcript on disk yet, keeping the same pinned UUID', () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    vi.stubEnv('HOME', home)
    const pinnedId = 'f1414343-1111-4111-8111-111111111111'
    const node = seedNode(db, cwd, { session_id: pinnedId })

    const launch = buildLaunchWithTranscriptGuard(db, node, { resume: true })
    expect(launch.args).not.toContain('--resume')
    expect(launch.args).toEqual(['--session-id', pinnedId])
    expect(launch.freshSessionId).toBe(pinnedId)
  })

  it('starts a stopped node with an unmaterialized pinned session_id via PtyManager without --resume and without exiting', async () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    vi.stubEnv('HOME', home)
    const pinnedId = 'f1414343-2222-4222-8222-222222222222'
    const node = seedNode(db, cwd, { session_id: pinnedId, exit_code: 1 })

    const fakeProc = {
      pid: 43210,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    }
    const spawnSpy = vi
      .spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockResolvedValue(fakeProc as never)
    const pty = new PtyManager(
      db,
      { onTerminal: () => undefined, onNodesChanged: () => undefined },
      () => ({})
    )
    try {
      await pty.start(node.id)
      expect(spawnSpy).toHaveBeenCalledTimes(1)
      const { launch } = spawnSpy.mock.calls[0]![0]
      expect(launch.args).not.toContain('--resume')
      expect(launch.args).toEqual(['--session-id', pinnedId])
      expect(pty.isLive(node.id)).toBe(true)
      expect(db.getNode(node.id)?.session_id).toBe(pinnedId)
    } finally {
      await pty.stopAll({ permanent: true })
    }
  })

  it('still passes --resume when the Claude transcript exists on disk (default home root)', () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    vi.stubEnv('HOME', home)
    const sessionId = 'f1414343-3333-4333-8333-333333333333'
    writeClaudeTranscript(home, cwd, sessionId)
    const node = seedNode(db, cwd, { session_id: sessionId })

    expect(hasSessionTranscriptOnDisk(db, node, 'claude', sessionId)).toBe(true)
    const launch = buildLaunchWithTranscriptGuard(db, node, { resume: true })
    expect(launch.args).toEqual(['--resume', sessionId])
    expect(launch.freshSessionId).toBeNull()
  })

  it('resolves wrapper alias home roots (CLAUDE_CONFIG_DIR and harness home) before deciding to resume', () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    const configDir = makeDir('studio-rg-cfg-')
    addPreset(db, 'alias-cfg', 'claude', 'my-cli', { HOME: home, CLAUDE_CONFIG_DIR: configDir })
    addPreset(db, 'alias-harness', 'claude', 'my-cli', { HOME: home })

    const cfgId = 'f1414343-4444-4444-8444-444444444444'
    const harnessId = 'f1414343-5555-4555-8555-555555555555'
    const missingId = 'f1414343-6666-4666-8666-666666666666'
    writeClaudeTranscript(configDir, cwd, cfgId, true)
    writeClaudeTranscript(join(home, '.my-cli', 'harnesses', 'claude', 'home'), cwd, harnessId)

    const cfgNode = seedNode(db, cwd, { preset_id: 'alias-cfg', session_id: cfgId })
    expect(buildLaunchWithTranscriptGuard(db, cfgNode, { resume: true }).args).toEqual([
      '--resume',
      cfgId,
    ])

    const missingCfgNode = { ...cfgNode, session_id: missingId }
    expect(buildLaunchWithTranscriptGuard(db, missingCfgNode, { resume: true }).args).toEqual([
      '--session-id',
      missingId,
    ])

    const harnessNode = { ...cfgNode, preset_id: 'alias-harness', session_id: harnessId }
    expect(buildLaunchWithTranscriptGuard(db, harnessNode, { resume: true }).args).toEqual([
      '--resume',
      harnessId,
    ])
  })

  it('rewrites custom claude --resume startup commands to pin --session-id when the transcript is missing', () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    const sessionId = 'f1414343-7777-4777-8777-777777777777'
    const node = seedNode(db, cwd, {
      preset_id: 'claude',
      startup_command: `HOME=${home} claude --resume ${sessionId}`,
      session_id: sessionId,
    })

    const missing = buildLaunchWithTranscriptGuard(db, node, { resume: true })
    expect(missing.args.at(-1)).toBe(`HOME=${home} claude --session-id ${sessionId}`)
    expect(missing.freshSessionId).toBe(sessionId)

    writeClaudeTranscript(home, cwd, sessionId)
    const existing = buildLaunchWithTranscriptGuard(db, node, { resume: true })
    expect(existing.args.at(-1)).toBe(`HOME=${home} claude --resume ${sessionId}`)
  })

  it('strips implicit -c / --continue when the tracked session has no transcript on disk', () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    addPreset(db, 'claude-cont', 'claude', 'claude', { HOME: home }, ['-c'])
    const pinnedId = 'f1414343-8888-4888-8888-888888888888'
    const node = seedNode(db, cwd, { preset_id: 'claude-cont', session_id: pinnedId })

    const launch = buildLaunchWithTranscriptGuard(db, node, { resume: true })
    expect(launch.args).toEqual(['--session-id', pinnedId])
  })

  it('guards Codex and Gemini resume args by transcript existence too', () => {
    const db = makeDb()
    const home = makeDir('studio-rg-home-')
    const cwd = makeDir('studio-rg-cwd-')
    vi.stubEnv('HOME', home)
    vi.stubEnv('HOME', home)

    const codexId = '01a1ce4e-9999-4999-8999-999999999999'
    const codexNode = seedNode(db, cwd, { preset_id: 'codex', session_id: codexId })
    expect(buildLaunchWithTranscriptGuard(db, codexNode, { resume: true }).args).toEqual([])

    const codexRolloutDir = join(home, '.codex', 'sessions', '2026', '12', '14')
    mkdirSync(codexRolloutDir, { recursive: true })
    writeFileSync(join(codexRolloutDir, `rollout-2026-12-14T00-00-00-${codexId}.jsonl`), '{}\n')
    expect(buildLaunchWithTranscriptGuard(db, codexNode, { resume: true }).args).toEqual([
      'resume',
      codexId,
    ])

    const geminiId = 'abcdef12-9999-4999-8999-999999999999'
    const geminiNode = { ...codexNode, preset_id: 'gemini', session_id: geminiId }
    expect(buildLaunchWithTranscriptGuard(db, geminiNode, { resume: true }).args).toEqual([])

    const hash = createHash('sha256').update(cwd).digest('hex')
    const geminiChatDir = join(home, '.gemini', 'tmp', hash, 'chats')
    mkdirSync(geminiChatDir, { recursive: true })
    writeFileSync(
      join(geminiChatDir, `session-1700000000000-${geminiId.slice(0, 8)}.jsonl`),
      `${JSON.stringify({ sessionId: geminiId, messages: [] })}\n`
    )
    expect(buildLaunchWithTranscriptGuard(db, geminiNode, { resume: true }).args).toEqual([
      '--resume',
      geminiId,
    ])
  })
})
