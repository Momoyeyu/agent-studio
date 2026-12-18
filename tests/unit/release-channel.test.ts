import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatWindowTitle } from '../../src/main/badge-presenter.ts'
import {
  formatChannelVersion,
  resolveReleaseChannel,
  resolveReleaseIdentity,
} from '../../src/shared/release-channel.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

const WRAPPER_PRESET: CommandPreset = {
  id: 'test-wrapper-beta',
  display_name: 'Test Wrapper',
  base_preset_id: 'claude',
  command: 'testwrapper',
  args: [],
  env: {},
  is_builtin: false,
  created_at: 1,
  updated_at: 1,
}

describe('release channel contract', () => {
  it('defaults to stable unless beta is explicitly requested', () => {
    for (const raw of [undefined, null, '', 'stable', 'STABLE', 'canary', '0', 'false']) {
      expect(resolveReleaseChannel(raw)).toBe('stable')
    }
    expect(resolveReleaseChannel('beta')).toBe('beta')
    expect(resolveReleaseChannel('  BETA  ')).toBe('beta')
  })

  it('keeps stable identity unchanged and isolates every beta identity token', () => {
    expect(resolveReleaseIdentity('stable')).toEqual({
      channel: 'stable',
      isBeta: false,
      appName: 'Agent Studio',
      appId: 'dev.agentstudio.app',
      userDataDirName: 'agent-studio',
      homeDirName: '.agent-studio',
    })
    expect(resolveReleaseIdentity('beta')).toEqual({
      channel: 'beta',
      isBeta: true,
      appName: 'Agent Studio Beta',
      appId: 'dev.agentstudio.app.beta',
      userDataDirName: 'agent-studio-beta',
      homeDirName: '.agent-studio-beta',
    })
  })

  it('formats beta display versions with short sha and stays idempotent', () => {
    expect(formatChannelVersion('stable', '0.7.10', 'abc1234def')).toBe('0.7.10')
    expect(formatChannelVersion('beta', '0.7.10', 'abc1234def')).toBe('0.7.10-beta.abc1234')
    expect(formatChannelVersion('beta', '0.7.10-beta.oldsha', 'abc1234def')).toBe(
      '0.7.10-beta.abc1234'
    )
    expect(formatChannelVersion('beta', '0.7.10', '')).toBe('0.7.10-beta.dev')
  })

  it('formats window titles per channel app name', () => {
    expect(formatWindowTitle(0, true)).toBe('Agent Studio')
    expect(formatWindowTitle(3, true, 'Agent Studio Beta')).toBe('(3) Agent Studio Beta')
    expect(formatWindowTitle(120, true, 'Agent Studio Beta')).toBe('(99+) Agent Studio Beta')
    expect(formatWindowTitle(3, false, 'Agent Studio Beta')).toBe('Agent Studio Beta')
  })
})

describe('channel path & runtime isolation', () => {
  let sandboxRoot = ''
  const savedEnv = { ...process.env }

  beforeEach(() => {
    sandboxRoot = mkdtempSync(join(tmpdir(), 'studio-beta-unit-'))
    delete process.env.AGENT_STUDIO_HOME
    delete process.env.AGENT_STUDIO_DB
    delete process.env.AGENT_STUDIO_SKILL_HOME
    Reflect.deleteProperty(globalThis, '__AGENT_STUDIO_CHANNEL__')
    Reflect.deleteProperty(globalThis, '__AGENT_STUDIO_BUILD_SHA__')
    vi.resetModules()
  })

  afterEach(() => {
    process.env = { ...savedEnv }
    Reflect.deleteProperty(globalThis, '__AGENT_STUDIO_CHANNEL__')
    Reflect.deleteProperty(globalThis, '__AGENT_STUDIO_BUILD_SHA__')
    vi.resetModules()
    rmSync(sandboxRoot, { recursive: true, force: true })
  })

  it('keeps stable default home, db, and shim paths under ~/.agent-studio', async () => {
    const paths = await import('../../src/kernel/paths.ts')
    expect(paths.studioHome()).toBe(join(homedir(), '.agent-studio'))
    expect(paths.defaultDbPath()).toBe(join(homedir(), '.agent-studio', 'studio.db'))
    expect(paths.cliBinDir()).toBe(join(homedir(), '.agent-studio', 'bin'))
  })

  it('derives kernel db and cli shims from AGENT_STUDIO_HOME while honoring AGENT_STUDIO_DB', async () => {
    const betaHome = join(sandboxRoot, '.agent-studio-beta')
    process.env.AGENT_STUDIO_HOME = betaHome
    const paths = await import('../../src/kernel/paths.ts')
    expect(paths.studioHome()).toBe(betaHome)
    expect(paths.defaultDbPath()).toBe(join(betaHome, 'studio.db'))
    expect(paths.cliBinDir()).toBe(join(betaHome, 'bin'))

    const explicitDb = join(sandboxRoot, 'custom', 'beta.db')
    process.env.AGENT_STUDIO_DB = explicitDb
    expect(paths.defaultDbPath()).toBe(explicitDb)
    expect(paths.cliBinDir()).toBe(join(betaHome, 'bin'))
  })

  it('routes beta runtime skill sync into ~/.agent-studio-beta without touching shared CLI homes', async () => {
    const betaHome = join(sandboxRoot, '.agent-studio-beta')
    process.env.AGENT_STUDIO_HOME = betaHome
    Object.assign(globalThis, { __AGENT_STUDIO_CHANNEL__: 'beta' })
    vi.resetModules()

    const { BUILD_CHANNEL, BUILD_IDENTITY } = await import('../../src/shared/release-channel.ts')
    const paths = await import('../../src/kernel/paths.ts')
    const skill = await import('../../src/kernel/skill.ts')
    const badges = await import('../../src/main/badge-presenter.ts')

    expect(BUILD_CHANNEL).toBe('beta')
    expect(BUILD_IDENTITY.appName).toBe('Agent Studio Beta')
    expect(paths.studioHome()).toBe(betaHome)
    expect(badges.formatWindowTitle(2, true)).toBe('(2) Agent Studio Beta')

    const cliEntry = join(REPO_ROOT, 'out', 'main', 'cli', 'studio.js')
    const status = skill.syncAgentStudioRuntime({
      presets: [WRAPPER_PRESET],
      cliEntryPath: cliEntry,
    })

    expect(status.installed).toBe(true)
    expect(status.up_to_date).toBe(true)
    expect(status.targets.length).toBeGreaterThan(0)
    for (const target of status.targets) {
      expect(target.startsWith(join(betaHome, 'skill-home'))).toBe(true)
      expect(existsSync(target)).toBe(true)
    }
    expect(status.cli_shim?.bin_dir).toBe(join(betaHome, 'bin'))
    const shimName = process.platform === 'win32' ? 'studio.cmd' : 'studio'
    const shimPath = join(betaHome, 'bin', shimName)
    expect(existsSync(shimPath)).toBe(true)
    expect(readFileSync(shimPath, 'utf8')).toContain('studio.js')
  })

  it('still honors an explicit AGENT_STUDIO_SKILL_HOME override in beta', async () => {
    process.env.AGENT_STUDIO_HOME = join(sandboxRoot, '.agent-studio-beta')
    const explicitSkillHome = join(sandboxRoot, 'explicit-skill-home')
    process.env.AGENT_STUDIO_SKILL_HOME = explicitSkillHome
    Object.assign(globalThis, { __AGENT_STUDIO_CHANNEL__: 'beta' })
    vi.resetModules()

    const skill = await import('../../src/kernel/skill.ts')
    const status = skill.getAgentStudioSkillStatus()
    expect(status.targets.length).toBeGreaterThan(0)
    for (const target of status.targets) {
      expect(target.startsWith(explicitSkillHome)).toBe(true)
    }
  })
})

describe('beta packaging script contract', () => {
  const runDry = (args: string[] = []) =>
    JSON.parse(
      execFileSync(process.execPath, ['scripts/package-beta.mjs', '--dry-run', ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          AGENT_STUDIO_BUILD_SHA: 'abc1234def',
          AGENT_STUDIO_BETA_OUT_DIR: '',
        },
      })
    ) as { betaVersion: string; outDir: string; builderArgs: string[] }

  it('overrides identity, version, and output dir without mutating electron-builder.yml', () => {
    const plan = runDry()
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string
    }
    expect(plan.betaVersion).toBe(`${pkg.version.split('-')[0]}-beta.abc1234`)
    expect(plan.outDir).toBe(join(REPO_ROOT, 'release-beta', plan.betaVersion))
    expect(plan.builderArgs).toEqual(
      expect.arrayContaining([
        '-c.appId=dev.agentstudio.app.beta',
        '-c.productName=Agent Studio Beta',
        `-c.extraMetadata.version=${plan.betaVersion}`,
        `-c.directories.output=${plan.outDir}`,
        '-c.nsis.shortcutName=Agent Studio Beta',
      ])
    )
  })

  it('refuses Applications dirs, stable data dir, and their subdirectories', () => {
    for (const dir of [
      '/Applications',
      '/Applications/Agent Studio Beta.app',
      join(homedir(), 'Applications', 'beta'),
      join(homedir(), '.agent-studio'),
      join(homedir(), '.agent-studio', 'dist'),
    ]) {
      expect(() => runDry(['--out-dir', dir])).toThrow()
    }
  })

  it('allows sibling paths that merely share a name prefix with protected dirs', () => {
    for (const dir of ['/Applications-beta', join(homedir(), '.agent-studio-beta')]) {
      expect(runDry(['--out-dir', dir]).outDir).toBe(resolve(dir))
    }
  })
})
