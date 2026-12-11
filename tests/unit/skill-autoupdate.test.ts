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
import { ensureCliShims } from '../../src/kernel/paths.ts'
import {
  computeBundledSkillHash,
  getAgentStudioSkillStatus,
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
  })

  afterEach(() => {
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
    expect(readFileSync(join(binDir, 'studio'), 'utf8')).toContain(cliEntry)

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
    ).toContain(isolatedClaudeConfig)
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

    ensureCliShims(cliEntry)
    utimesSync(shimFile, fixedTime, fixedTime)
    const beforeEnsure = statSync(shimFile).mtimeMs
    fsMockState.renameCalls = []
    ensureCliShims(cliEntry)
    expect(fsMockState.renameCalls).toEqual([])
    expect(statSync(shimFile).mtimeMs).toBe(beforeEnsure)
  })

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
})
