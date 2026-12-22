import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandPreset } from '../../src/shared/types.ts'

const fsMockState = {
  renameHook: null as ((oldPath: string, newPath: string) => void) | null,
  renameCalls: [] as Array<{ oldPath: string; newPath: string }>,
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (oldPath: string, newPath: string) => {
      fsMockState.renameCalls.push({ oldPath: String(oldPath), newPath: String(newPath) })
      fsMockState.renameHook?.(String(oldPath), String(newPath))
      actual.renameSync(oldPath, newPath)
    },
  }
})

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StudioDb } from '../../src/kernel/db.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import {
  computeBundledSkillHash,
  getAgentStudioSkillStatus,
  installAgentStudioSkill,
  readSkillMarkdown,
  syncAgentStudioRuntime,
} from '../../src/kernel/skill.ts'

const makeErrno = (code: string, message: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: ${message}`), { code })

const makePreset = (overrides: Partial<CommandPreset>): CommandPreset => ({
  id: 'custom-preset',
  base_preset_id: 'claude',
  display_name: 'Custom Preset',
  command: 'claude',
  args: [],
  env: {},
  is_builtin: false,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

const listTempFiles = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) return listTempFiles(full)
        return entry.name.endsWith('.tmp') ? [full] : []
      })
    : []

describe('Skill & CLI shim automatic runtime sync', () => {
  let root = ''
  let home = ''
  let binDir = ''
  let cliEntry = ''
  let waitDelays: number[] = []
  const prevStudioHome = process.env.AGENT_STUDIO_HOME

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'studio-autoupdate-'))
    home = join(root, 'home')
    binDir = join(root, 'studio-home', 'bin')
    cliEntry = join(root, 'app', 'studio.js')
    mkdirSync(home, { recursive: true })
    mkdirSync(join(root, 'app'), { recursive: true })
    writeFileSync(cliEntry, '// cli entry\n', 'utf8')
    process.env.AGENT_STUDIO_HOME = join(root, 'studio-home')
    fsMockState.renameHook = null
    fsMockState.renameCalls = []
    waitDelays = []
    vi.spyOn(Atomics, 'wait').mockImplementation((_array, _index, _value, timeout) => {
      waitDelays.push(Number(timeout))
      return 'timed-out'
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fsMockState.renameHook = null
    if (prevStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME
    else process.env.AGENT_STUDIO_HOME = prevStudioHome
    rmSync(root, { recursive: true, force: true })
  })

  it('overwrites stale/tampered/missing skills and shims, prunes removed bundled files, and leaves other skills untouched', () => {
    const claudeSkill = join(home, '.claude', 'skills', 'agent-studio')
    const agentsSkill = join(home, '.agents', 'skills', 'agent-studio')
    mkdirSync(join(claudeSkill, 'references'), { recursive: true })
    mkdirSync(agentsSkill, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(claudeSkill, 'SKILL.md'), 'old bundled version', 'utf8')
    writeFileSync(join(claudeSkill, 'references', 'removed-in-v050.md'), 'stale reference', 'utf8')
    writeFileSync(join(agentsSkill, 'SKILL.md'), 'tampered content', 'utf8')
    writeFileSync(join(binDir, 'studio'), 'old shim', 'utf8')

    const neighborClaude = join(home, '.claude', 'skills', 'my-custom-skill', 'SKILL.md')
    const neighborAgents = join(home, '.agents', 'skills', 'team-notes', 'notes.md')
    const neighborClaudeRef = join(
      home,
      '.claude',
      'skills',
      'my-custom-skill',
      'references',
      'keep.md'
    )
    mkdirSync(join(home, '.claude', 'skills', 'my-custom-skill', 'references'), { recursive: true })
    mkdirSync(join(home, '.agents', 'skills', 'team-notes'), { recursive: true })
    writeFileSync(neighborClaude, '# user skill', 'utf8')
    writeFileSync(neighborClaudeRef, 'user reference', 'utf8')
    writeFileSync(neighborAgents, 'user notes', 'utf8')

    const status = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })

    expect(status.auto_updated).toBe(true)
    expect(status.up_to_date).toBe(true)
    expect(status.installed).toBe(true)
    expect(status.missing_paths).toEqual([])
    expect(status.sync_errors).toEqual([])
    expect(status.skill_hash).toMatch(/^[0-9a-f]{12}$/)
    expect(status.skill_hash).toBe(computeBundledSkillHash())
    expect(status.last_sync_at).not.toBeNull()
    expect(status.cli_shim.up_to_date).toBe(true)
    expect(status.cli_shim.bin_dir).toBe(binDir)

    expect(readFileSync(join(claudeSkill, 'SKILL.md'), 'utf8')).toBe(readSkillMarkdown())
    expect(readFileSync(join(agentsSkill, 'SKILL.md'), 'utf8')).toBe(readSkillMarkdown())
    expect(existsSync(join(claudeSkill, 'references', 'removed-in-v050.md'))).toBe(false)
    const studioShim = join(binDir, 'studio')
    const agentStudioShim = join(binDir, 'agent-studio')
    const studioShimContent = readFileSync(studioShim, 'utf8')
    expect(studioShimContent).toContain(cliEntry)
    expect(readFileSync(agentStudioShim, 'utf8')).toBe(studioShimContent)
    if (process.platform !== 'win32') {
      expect(statSync(studioShim).mode & 0o111).not.toBe(0)
      expect(statSync(agentStudioShim).mode & 0o111).not.toBe(0)
    }
    expect(
      fsMockState.renameCalls.some(
        ({ oldPath, newPath }) => newPath === studioShim && oldPath.endsWith('.tmp')
      )
    ).toBe(true)
    expect(listTempFiles(binDir)).toEqual([])

    expect(readFileSync(neighborClaude, 'utf8')).toBe('# user skill')
    expect(readFileSync(neighborClaudeRef, 'utf8')).toBe('user reference')
    expect(readFileSync(neighborAgents, 'utf8')).toBe('user notes')

    const queried = getAgentStudioSkillStatus(home, [], cliEntry, binDir)
    expect(queried.up_to_date).toBe(true)
    expect(queried.skill_hash).toBe(status.skill_hash)
  })

  it('syncs into custom presets that inject CLAUDE_CONFIG_DIR or an isolated HOME / USERPROFILE', () => {
    const isolatedClaudeConfig = join(root, 'isolated-claude-config')
    const isolatedHome = join(root, 'isolated-home')
    const isolatedProfile = join(root, 'isolated-profile')
    const presets = [
      makePreset({
        id: 'team-claude',
        base_preset_id: 'claude',
        env: { CLAUDE_CONFIG_DIR: isolatedClaudeConfig },
      }),
      makePreset({
        id: 'isolated-codex',
        base_preset_id: 'codex',
        command: 'codex',
        env: { HOME: isolatedHome },
      }),
      makePreset({
        id: 'isolated-win-claude',
        base_preset_id: 'claude',
        env: { USERPROFILE: isolatedProfile },
      }),
    ]

    const status = syncAgentStudioRuntime({ home, presets, binDir, cliEntryPath: cliEntry })
    expect(status.up_to_date).toBe(true)

    const expectedSkillFiles = [
      join(isolatedClaudeConfig, 'skills', 'agent-studio', 'SKILL.md'),
      join(isolatedHome, '.claude', 'skills', 'agent-studio', 'SKILL.md'),
      join(isolatedHome, '.agents', 'skills', 'agent-studio', 'SKILL.md'),
      join(isolatedHome, '.codex', 'skills', 'agent-studio', 'SKILL.md'),
      join(isolatedHome, '.gemini', 'skills', 'agent-studio', 'SKILL.md'),
      join(isolatedProfile, '.claude', 'skills', 'agent-studio', 'SKILL.md'),
      join(isolatedProfile, '.agents', 'skills', 'agent-studio', 'SKILL.md'),
    ]
    for (const file of expectedSkillFiles) {
      expect(status.targets).toContain(file)
      expect(readFileSync(file, 'utf8')).toBe(readSkillMarkdown())
    }
    expect(existsSync(join(isolatedClaudeConfig, 'commands', 'agent-studio.md'))).toBe(true)
    expect(existsSync(join(isolatedHome, '.claude', 'commands', 'agent-studio.md'))).toBe(true)
    expect(existsSync(join(isolatedHome, '.gemini', 'commands', 'agent-studio.toml'))).toBe(true)
    expect(
      readFileSync(join(isolatedClaudeConfig, 'commands', 'agent-studio.md'), 'utf8')
    ).toContain(isolatedClaudeConfig.replaceAll('\\', '/'))
  })

  it('ships English instructions and only discovers real configuration directories', () => {
    const config = join(root, 'profiles', 'name=dev')
    const presets = [
      makePreset({
        command: 'codex',
        base_preset_id: 'codex',
        args: [
          '-c',
          'model_reasoning_effort="max"',
          '--config=features.plan=true',
          '--config-dir',
          config,
        ],
      }),
      makePreset({ command: '/bin/sh', args: ['-c', 'exec an-example', '--config-dir', 'unused'] }),
    ]
    const { targets } = getAgentStudioSkillStatus(home, presets, cliEntry, binDir)
    expect(targets).toContain(join(config, 'skills', 'agent-studio', 'SKILL.md'))
    expect(targets.join('\n')).not.toMatch(
      /model_reasoning_effort|features\.plan|exec an-example|unused/
    )

    syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })
    for (const path of [
      '.agents/skills/agent-studio/SKILL.md',
      '.agents/skills/agent-studio/references/cli.md',
      '.agents/skills/agent-studio/references/supervision.md',
      '.claude/commands/agent-studio.md',
      '.gemini/commands/agent-studio.toml',
    ]) {
      const instructions = readFileSync(join(home, path), 'utf8')
      expect(instructions).not.toMatch(/\p{Script=Han}/u)
      expect(instructions).toContain('studio report --user')
    }
  })

  it('performs zero disk writes when a second sync finds identical content', () => {
    const first = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })
    expect(first.auto_updated).toBe(true)

    const skillFile = join(home, '.claude', 'skills', 'agent-studio', 'SKILL.md')
    const shimFile = join(binDir, 'studio')
    const fixedTime = new Date('2024-01-01T00:00:00Z')
    utimesSync(skillFile, fixedTime, fixedTime)
    utimesSync(shimFile, fixedTime, fixedTime)
    const skillMtime = statSync(skillFile).mtimeMs
    const shimMtime = statSync(shimFile).mtimeMs

    fsMockState.renameCalls = []
    const second = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })

    expect(second.auto_updated).toBe(false)
    expect(second.up_to_date).toBe(true)
    expect(fsMockState.renameCalls).toEqual([])
    expect(statSync(skillFile).mtimeMs).toBe(skillMtime)
    expect(statSync(shimFile).mtimeMs).toBe(shimMtime)
  })

  it.skipIf(process.platform === 'win32')(
    'rewrites a host shim via atomic rename when only its executable mode drifted',
    () => {
      syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })

      const shimFile = join(binDir, 'studio')
      chmodSync(shimFile, 0o644)
      fsMockState.renameCalls = []

      const repaired = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })

      expect(repaired.auto_updated).toBe(true)
      expect(repaired.cli_shim.up_to_date).toBe(true)
      expect(statSync(shimFile).mode & 0o111).not.toBe(0)
      expect(
        fsMockState.renameCalls.some(
          ({ oldPath, newPath }) => newPath === shimFile && oldPath.endsWith('.tmp')
        )
      ).toBe(true)
      expect(listTempFiles(binDir)).toEqual([])
    }
  )

  it('retries atomic rename on transient EPERM/EBUSY and leaves no temporary files behind', () => {
    const lockedShim = join(binDir, 'studio')
    let attempts = 0
    fsMockState.renameHook = (_oldPath, newPath) => {
      if (newPath !== lockedShim) return
      attempts += 1
      if (attempts === 1) throw makeErrno('EPERM', 'operation not permitted, rename')
      if (attempts === 2) throw makeErrno('EBUSY', 'resource busy or locked, rename')
    }

    const status = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })

    expect(attempts).toBe(3)
    expect(waitDelays).toEqual([50, 100])
    expect(status.up_to_date).toBe(true)
    expect(status.sync_errors).toEqual([])
    expect(readFileSync(lockedShim, 'utf8')).toContain(cliEntry)
    expect(listTempFiles(binDir)).toEqual([])
    expect(listTempFiles(home)).toEqual([])
  })

  it('records path and error code on persistent EPERM/EACCES without throwing, and recovers on force sync', () => {
    const lockedShim = join(binDir, 'studio')
    const lockedSkill = join(home, '.claude', 'skills', 'agent-studio', 'SKILL.md')
    fsMockState.renameHook = (_oldPath, newPath) => {
      if (newPath === lockedShim) throw makeErrno('EPERM', 'operation not permitted, rename')
      if (newPath === lockedSkill) throw makeErrno('EACCES', 'permission denied, rename')
    }

    const failed = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })

    expect(failed.up_to_date).toBe(false)
    expect(failed.cli_shim.up_to_date).toBe(false)
    expect(failed.sync_errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: lockedSkill, error: expect.stringContaining('EACCES') }),
        expect.objectContaining({ path: lockedShim, error: expect.stringContaining('EPERM') }),
      ])
    )
    expect(failed.cli_shim.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: lockedShim, error: expect.stringContaining('EPERM') }),
      ])
    )
    expect(waitDelays).toEqual([50, 100, 200, 400, 50, 100, 200, 400])
    expect(listTempFiles(binDir)).toEqual([])
    expect(listTempFiles(home)).toEqual([])

    const reported = getAgentStudioSkillStatus(home, [], cliEntry, binDir)
    expect(reported.up_to_date).toBe(false)
    expect(reported.sync_errors.length).toBe(2)

    fsMockState.renameHook = null
    const recovered = syncAgentStudioRuntime({
      home,
      binDir,
      cliEntryPath: cliEntry,
      force: true,
    })

    expect(recovered.up_to_date).toBe(true)
    expect(recovered.auto_updated).toBe(true)
    expect(recovered.sync_errors).toEqual([])
    expect(recovered.cli_shim.up_to_date).toBe(true)
    expect(readFileSync(lockedSkill, 'utf8')).toBe(readSkillMarkdown())
    expect(readFileSync(lockedShim, 'utf8')).toContain(cliEntry)
  })

  it('preserves user notes in the skill root while pruning stale references, and honors force on manual reinstall', () => {
    const claudeSkill = join(home, '.claude', 'skills', 'agent-studio')
    mkdirSync(join(claudeSkill, 'references'), { recursive: true })
    writeFileSync(join(claudeSkill, 'NOTES.md'), 'my personal notes', 'utf8')
    writeFileSync(join(claudeSkill, 'references', 'legacy.md'), 'stale ref', 'utf8')

    syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })
    expect(readFileSync(join(claudeSkill, 'NOTES.md'), 'utf8')).toBe('my personal notes')
    expect(existsSync(join(claudeSkill, 'references', 'legacy.md'))).toBe(false)

    fsMockState.renameCalls = []
    const forced = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry, force: true })
    expect(forced.auto_updated).toBe(true)
    expect(fsMockState.renameCalls.length).toBeGreaterThan(0)
  })

  it('clears reported file sync errors after the user repairs files externally via studio skill install', () => {
    const lockedSkill = join(home, '.claude', 'skills', 'agent-studio', 'SKILL.md')
    fsMockState.renameHook = (_oldPath, newPath) => {
      if (newPath === lockedSkill) throw makeErrno('EACCES', 'permission denied, rename')
    }
    const failed = syncAgentStudioRuntime({ home, binDir, cliEntryPath: cliEntry })
    expect(failed.sync_errors).toHaveLength(1)
    expect(waitDelays).toEqual([50, 100, 200, 400])

    fsMockState.renameHook = null
    installAgentStudioSkill(home)

    const reported = getAgentStudioSkillStatus(home, [], cliEntry, binDir)
    expect(reported.up_to_date).toBe(true)
    expect(reported.sync_errors).toEqual([])
  })

  it('bootstrap syncs Skill and CLI without altering node session_ids or spawning stopped nodes', async () => {
    const dbPath = join(root, 'studio.db')
    const seedDb = new StudioDb(dbPath)
    const project = seedDb.createProject({ name: 'p', root_dir: root })
    const now = Date.now()
    seedDb.insertTaskWithRoot(
      {
        id: 't-1',
        project_id: project.id,
        name: 't',
        root_node_id: 'n-root',
        created_at: now,
        updated_at: now,
      },
      {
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
        cwd: root,
        status: 'running',
        session_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        sort_order: 0,
        unread_count: 0,
        last_active_at: now,
        exit_code: null,
        created_at: now,
        updated_at: now,
      },
      'seed-root-token'
    )
    seedDb.createNode({
      id: 'n-stopped',
      task_id: 't-1',
      parent_id: 'n-root',
      name: 'stopped',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: root,
      status: 'stopped',
      session_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      last_active_at: now,
      exit_code: null,
    })
    seedDb.close()

    const prevSkillHome = process.env.AGENT_STUDIO_SKILL_HOME
    process.env.AGENT_STUDIO_SKILL_HOME = home
    const kernel = await bootstrapKernel({ dbPath, masterToken: 'test-token', autoRestore: false })
    try {
      const status = getAgentStudioSkillStatus(home, kernel.db.listPresets(), cliEntry, binDir)
      expect(status.installed).toBe(true)
      expect(status.skill_hash).toBe(computeBundledSkillHash())
      expect(kernel.db.getNode('n-root')?.session_id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
      const stopped = kernel.db.getNode('n-stopped')
      expect(stopped?.session_id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
      expect(stopped?.status).toBe('stopped')
      expect(kernel.pty.isLive('n-stopped')).toBe(false)
    } finally {
      await kernel.shutdown()
      if (prevSkillHome === undefined) delete process.env.AGENT_STUDIO_SKILL_HOME
      else process.env.AGENT_STUDIO_SKILL_HOME = prevSkillHome
    }
  })
})
