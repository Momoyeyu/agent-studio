import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCliProbeEnv,
  CliAvailability,
  CliNotInstalledError,
  findCliExecutable,
} from '../../src/kernel/cli-availability.ts'
import { resolveInLoginShell, type ShellExecFile } from '../../src/kernel/cli-shell-resolve.ts'
import {
  CLI_INSTALL_HINTS,
  CLI_INSTALL_SPECS,
  CLI_NOT_INSTALLED_CODE,
  type CliInstallPlatformKey,
  type CliInstallRecipe,
  type CliInstallSpec,
  cliInstallPlatformKey,
  extractExecutableToken,
  hasCliInstallSpec,
  isCliInstallAction,
  resolveCliInstallRecipe,
  type CliInstallAction as SpecCliInstallAction,
  type CliInstallJob as SpecCliInstallJob,
  type CliInstallJobStatus as SpecCliInstallJobStatus,
} from '../../src/shared/cli-installation.ts'
import { BUILTIN_PRESET_IDS, PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type {
  CliInstallAction,
  CliInstallJob,
  CliInstallJobStatus,
  CommandPreset,
  StudioEvent,
} from '../../src/shared/types.ts'

const dirs: string[] = []
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-cli-detect-'))
  dirs.push(dir)
  return dir
}

const writeExecutable = (dir: string, name: string, mode = 0o755) => {
  const file = join(dir, name)
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
  chmodSync(file, mode)
  return file
}

const makePreset = (overrides: Partial<CommandPreset> & { id: string }): CommandPreset => ({
  base_preset_id: null,
  display_name: overrides.id,
  command: overrides.id,
  args: [],
  env: {},
  is_builtin: false,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('extractExecutableToken', () => {
  it('extracts the first executable token across quoting, env prefixes, shells, and separators', () => {
    expect(extractExecutableToken('claude')).toBe('claude')
    expect(extractExecutableToken('  kimi --auto -m k2  ')).toBe('kimi')
    expect(extractExecutableToken('"/opt/My Tools/claude" --resume')).toBe('/opt/My Tools/claude')
    expect(extractExecutableToken("'/usr/local/bin/codex' exec")).toBe('/usr/local/bin/codex')
    expect(extractExecutableToken('FOO=1 BAR="a b" claude --flag')).toBe('claude')
    expect(extractExecutableToken('env -u FOO BAR=2 wrapper-cli claude')).toBe('wrapper-cli')
    expect(extractExecutableToken('sh -c "gemini --yolo"')).toBe('gemini')
    expect(extractExecutableToken('cmd /c "qwen --yolo"')).toBe('qwen')
    expect(extractExecutableToken('powershell -Command "& opencode"')).toBe('opencode')
    expect(extractExecutableToken('agy --flag && echo done')).toBe('agy')
    expect(extractExecutableToken('C:\\Tools\\claude.cmd --x')).toBe('C:\\Tools\\claude.cmd')
  })

  it('returns null when no executable token can be determined', () => {
    expect(extractExecutableToken('')).toBeNull()
    expect(extractExecutableToken('   ')).toBeNull()
    expect(extractExecutableToken('FOO=1 BAR=2')).toBeNull()
    expect(extractExecutableToken('env -i')).toBeNull()
    expect(extractExecutableToken('&& claude')).toBeNull()
  })
})

// Clean-room allowlist: only official vendor hosts and official public npm packages may ever
// appear; any other domain (e.g. an internal mirror or wrapper host) fails these guards.
const OFFICIAL_INSTALL_HOSTS = new Set([
  'claude.ai',
  'code.claude.com',
  'github.com',
  'code.kimi.com',
  'antigravity.google',
  'opencode.ai',
])
const OFFICIAL_NPM_PACKAGES = new Set([
  '@anthropic-ai/claude-code',
  '@openai/codex',
  '@google/gemini-cli',
  '@moonshot-ai/kimi-code',
  '@opencode/cli',
  '@qwen-code/qwen-code',
  'opencode-ai',
])
const DOMAIN_LIKE_RE =
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|cn|ai|google|sh|internal|corp|local)\b/gi
const URL_RE = /https?:\/\/[^\s);|]+/g
const NPM_INSTALL_RE = /npm install -g\s+(@?[\w./-]+)/g

const expectOfficialCleanRoomText = (label: string, text: string, requireUrl = false) => {
  expect(text, label).not.toMatch(/token|permissions/i)
  const urls = text.match(URL_RE) ?? []
  if (requireUrl) expect(urls.length, label).toBeGreaterThan(0)
  for (const url of urls) {
    expect(OFFICIAL_INSTALL_HOSTS.has(new URL(url).host), `${label}: ${url}`).toBe(true)
  }
  for (const match of text.matchAll(NPM_INSTALL_RE)) {
    const pkg = (match[1] ?? '').replace(/@latest$/, '')
    expect(OFFICIAL_NPM_PACKAGES.has(pkg), `${label}: ${match[1]}`).toBe(true)
  }
  const withoutUrls = text.replace(URL_RE, '')
  for (const domain of withoutUrls.match(DOMAIN_LIKE_RE) ?? []) {
    expect(
      OFFICIAL_INSTALL_HOSTS.has(domain.toLowerCase()),
      `${label}: unexpected domain ${domain}`
    ).toBe(true)
  }
}

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

describe('CLI_INSTALL_HINTS', () => {
  it('covers all 7 public CLIs with official public install commands/links only', () => {
    expect([...BUILTIN_PRESET_IDS].sort()).toEqual(
      ['agy', 'claude', 'codex', 'gemini', 'kimi', 'opencode', 'qwen'].sort()
    )
    for (const id of BUILTIN_PRESET_IDS) {
      const hint = CLI_INSTALL_HINTS[id]
      if (!hint) throw new Error(`missing install hint for ${id}`)
      expectOfficialCleanRoomText(id, hint, true)
    }
  })

  it('mentions the primary CLI_INSTALL_SPECS install command for every built-in', () => {
    expect(BUILTIN_PRESET_IDS).toHaveLength(7)
    for (const id of BUILTIN_PRESET_IDS) {
      const hint = CLI_INSTALL_HINTS[id]
      const spec = CLI_INSTALL_SPECS[id]
      if (!hint || !spec) throw new Error(`missing install hint or spec for ${id}`)
      expect(hint, `${id} posix`).toContain(spec.install.posix.command)
      expect(hint, `${id} win32`).toContain(spec.install.win32.command)
    }
  })
})

describe('CLI_INSTALL_SPECS & resolveCliInstallRecipe', () => {
  const bothPlatforms = (
    recipe: CliInstallRecipe
  ): Record<CliInstallPlatformKey, CliInstallRecipe> => ({
    posix: recipe,
    win32: recipe,
  })
  const expectedSpecs: Record<string, CliInstallSpec> = {
    claude: {
      install: {
        posix: { command: 'curl -fsSL https://claude.ai/install.sh | bash', runner: 'shell' },
        win32: { command: 'irm https://claude.ai/install.ps1 | iex', runner: 'powershell' },
      },
      update: bothPlatforms({ command: 'claude update', runner: 'shell' }),
    },
    codex: {
      install: bothPlatforms({
        command: 'npm install -g @openai/codex@latest',
        runner: 'shell',
      }),
      update: bothPlatforms({
        command: 'npm install -g @openai/codex@latest',
        runner: 'shell',
      }),
    },
    gemini: {
      install: bothPlatforms({
        command: 'npm install -g @google/gemini-cli@latest',
        runner: 'shell',
      }),
      update: bothPlatforms({
        command: 'npm install -g @google/gemini-cli@latest',
        runner: 'shell',
      }),
    },
    kimi: {
      install: {
        posix: {
          command: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
          runner: 'shell',
        },
        win32: {
          command: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
          runner: 'powershell',
        },
      },
      update: bothPlatforms({ command: 'kimi upgrade --yes', runner: 'shell' }),
    },
    agy: {
      install: {
        posix: {
          command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
          runner: 'shell',
        },
        win32: {
          command: 'irm https://antigravity.google/cli/install.ps1 | iex',
          runner: 'powershell',
        },
      },
      update: bothPlatforms({ command: 'agy update', runner: 'shell' }),
    },
    opencode: {
      install: {
        posix: { command: 'curl -fsSL https://opencode.ai/v2/install | bash', runner: 'shell' },
        win32: { command: 'npm install -g @opencode/cli@latest', runner: 'shell' },
      },
      update: bothPlatforms({ command: 'opencode upgrade', runner: 'shell' }),
    },
    qwen: {
      install: bothPlatforms({
        command: 'npm install -g @qwen-code/qwen-code@latest',
        runner: 'shell',
      }),
      update: bothPlatforms({
        command: 'npm install -g @qwen-code/qwen-code@latest',
        runner: 'shell',
      }),
    },
  }
  const actions: CliInstallAction[] = ['install', 'update']
  const platformCases: Array<{ platform: string; key: CliInstallPlatformKey }> = [
    { platform: 'darwin', key: 'posix' },
    { platform: 'linux', key: 'posix' },
    { platform: 'win32', key: 'win32' },
  ]

  it('covers exactly the 7 public built-in preset ids', () => {
    const sortedBuiltins = [...BUILTIN_PRESET_IDS].sort()
    expect(sortedBuiltins).toEqual(['agy', 'claude', 'codex', 'gemini', 'kimi', 'opencode', 'qwen'])
    expect(Object.keys(CLI_INSTALL_SPECS).sort()).toEqual(sortedBuiltins)
    for (const id of BUILTIN_PRESET_IDS) {
      expect(hasCliInstallSpec(id), id).toBe(true)
    }
  })

  it('matches the exact install and update recipe table on darwin, linux, and win32', () => {
    expect(cliInstallPlatformKey('darwin')).toBe('posix')
    expect(cliInstallPlatformKey('linux')).toBe('posix')
    expect(cliInstallPlatformKey('win32')).toBe('win32')
    for (const id of BUILTIN_PRESET_IDS) {
      const expected = expectedSpecs[id]
      if (!expected) throw new Error(`missing expected spec for ${id}`)
      expect(CLI_INSTALL_SPECS[id], id).toEqual(expected)
      for (const action of actions) {
        for (const { platform, key } of platformCases) {
          expect(
            resolveCliInstallRecipe(id, action, platform),
            `${id} ${action} ${platform}`
          ).toEqual(expected[action][key])
        }
      }
    }
  })

  it('keeps recipes single-line, non-interactive, and runner-consistent per platform', () => {
    expect(CLI_INSTALL_SPECS.kimi?.update.posix.command).toContain('--yes')
    expect(CLI_INSTALL_SPECS.kimi?.update.win32.command).toContain('--yes')
    for (const id of BUILTIN_PRESET_IDS) {
      for (const action of actions) {
        for (const { platform, key } of platformCases) {
          const recipe = resolveCliInstallRecipe(id, action, platform)
          if (!recipe) throw new Error(`missing recipe for ${id} ${action} ${platform}`)
          const label = `${id} ${action} ${platform}`
          const { command, runner } = recipe
          expect(command, label).not.toMatch(/[\r\n]/)
          if (key === 'posix') expect(runner, label).toBe('shell')
          if (runner === 'powershell') {
            expect(key, label).toBe('win32')
            expect(command, label).toMatch(/^irm https:\/\/\S+ \| iex$/)
          }
          if (command.startsWith('curl ')) {
            expect(runner, label).toBe('shell')
            expect(command, label).toMatch(/^curl -fsSL https:\/\/\S+ \| bash$/)
          }
          if (command.includes('npm install')) {
            expect(runner, label).toBe('shell')
            expect(command, label).toMatch(/^npm install -g \S+@latest$/)
          }
        }
      }
    }
  })

  it('returns no recipe for custom aliases, unknown ids, empty ids, or prototype keys', () => {
    expect(hasCliInstallSpec('my-claude-alias')).toBe(false)
    expect(hasCliInstallSpec('team-claude')).toBe(false)
    expect(hasCliInstallSpec('toString')).toBe(false)
    expect(hasCliInstallSpec('constructor')).toBe(false)
    expect(hasCliInstallSpec('__proto__')).toBe(false)
    expect(hasCliInstallSpec('')).toBe(false)

    expect(resolveCliInstallRecipe('team-claude', 'install', 'darwin')).toBeNull()
    expect(resolveCliInstallRecipe('my-claude-alias', 'update', 'linux')).toBeNull()
    expect(resolveCliInstallRecipe('toString', 'update', 'win32')).toBeNull()
    expect(resolveCliInstallRecipe('__proto__', 'install', 'darwin')).toBeNull()
    expect(resolveCliInstallRecipe('', 'install', 'linux')).toBeNull()
  })

  it('validates CliInstallAction values with isCliInstallAction', () => {
    expect(isCliInstallAction('install')).toBe(true)
    expect(isCliInstallAction('update')).toBe(true)
    for (const invalid of ['remove', '', undefined, null, 123, {}]) {
      expect(isCliInstallAction(invalid), String(invalid)).toBe(false)
    }
  })

  it('uses only official vendor hosts and npm packages across every recipe command', () => {
    const allRecipes = BUILTIN_PRESET_IDS.flatMap((id) => {
      const spec = CLI_INSTALL_SPECS[id]
      if (!spec) throw new Error(`missing install spec for ${id}`)
      return actions.flatMap((action) =>
        (['posix', 'win32'] as const).map((key) => ({
          label: `${id} ${action} ${key}`,
          command: spec[action][key].command,
        }))
      )
    })
    expect(allRecipes).toHaveLength(BUILTIN_PRESET_IDS.length * 4)
    for (const { label, command } of allRecipes) {
      expectOfficialCleanRoomText(label, command)
    }
  })

  it('re-exports CliInstallJob, CliInstallAction, and CliInstallJobStatus from shared/types.ts', () => {
    const action: CliInstallAction = 'update'
    const status: CliInstallJobStatus = 'succeeded'
    const job: CliInstallJob = {
      preset_id: 'claude',
      action,
      status,
      command: 'claude update',
      started_at: 1000,
      finished_at: 1500,
    }
    const event: Extract<StudioEvent, { type: 'cli_install' }> = { type: 'cli_install', job }
    const eventJob: CliInstallJob = event.job
    const exactTypes: [
      IsExact<CliInstallAction, SpecCliInstallAction>,
      IsExact<CliInstallJobStatus, SpecCliInstallJobStatus>,
      IsExact<CliInstallJob, SpecCliInstallJob>,
      IsExact<Extract<StudioEvent, { type: 'cli_install' }>['job'], CliInstallJob>,
    ] = [true, true, true, true]

    expect(event.type).toBe('cli_install')
    expect(eventJob).toBe(job)
    expect(exactTypes).toEqual([true, true, true, true])
  })
})

describe('findCliExecutable & buildCliProbeEnv', () => {
  it.skipIf(process.platform === 'win32')(
    'requires an executable regular file on POSIX (rejects missing, non-executable, directories)',
    () => {
      const binA = makeDir()
      const binB = makeDir()
      writeExecutable(binA, 'noexec', 0o644)
      mkdirSync(join(binA, 'adir'))
      const okPath = writeExecutable(binB, 'mycli')
      const env = { PATH: [binA, binB].join(delimiter) }
      expect(findCliExecutable('missing', env, 'linux')).toBeNull()
      expect(findCliExecutable('noexec', env, 'linux')).toBeNull()
      expect(findCliExecutable('adir', env, 'linux')).toBeNull()
      expect(findCliExecutable('mycli', env, 'linux')).toBe(okPath)
      expect(findCliExecutable(okPath, { PATH: '' }, 'linux')).toBe(okPath)
      expect(findCliExecutable(join(binA, 'noexec'), { PATH: '' }, 'linux')).toBeNull()
    }
  )

  it('resolves Windows PATHEXT (.exe/.cmd/.bat/.ps1) with priority and case-insensitive Path', () => {
    const binA = makeDir()
    const binB = makeDir()
    writeFileSync(join(binA, 'claude.cmd'), '@echo off\r\n')
    writeFileSync(join(binB, 'claude.exe'), '')
    writeFileSync(join(binA, 'gemini.bat'), '@echo off\r\n')
    writeFileSync(join(binA, 'tool.ps1'), 'Write-Output hi\r\n')
    mkdirSync(join(binA, 'fake.exe'))
    const env = { Path: `${binA};${binB}`, PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' }
    // Directory order wins across PATH entries (matching CreateProcess / resolveLaunchForPlatform)...
    expect(findCliExecutable('claude', env, 'win32')).toBe(join(binA, 'claude.cmd'))
    // ...and within one directory `.exe` takes priority over `.cmd`.
    writeFileSync(join(binA, 'claude.exe'), '')
    expect(findCliExecutable('claude', env, 'win32')).toBe(join(binA, 'claude.exe'))
    expect(findCliExecutable('gemini', env, 'win32')).toBe(join(binA, 'gemini.bat'))
    expect(findCliExecutable('tool', env, 'win32')).toBe(join(binA, 'tool.ps1'))
    expect(findCliExecutable('fake', env, 'win32')).toBeNull()
    expect(findCliExecutable('missing', env, 'win32')).toBeNull()
  })

  it('composes the probe PATH like buildSpawnEnv minus shim dir and AGENT_STUDIO_* variables', () => {
    const sep = process.platform === 'win32' ? ';' : ':'
    const base = {
      PATH: ['/inh/a', '/inh/b'].join(sep),
      AGENT_STUDIO_NODE_ID: 'n-secret',
      AGENT_STUDIO_TOKEN: 'tok',
      KEEP: '1',
    }
    const env = buildCliProbeEnv({
      userPath: ['/user/bin'].join(sep),
      extraPath: ['/preset/bin'].join(sep),
      baseEnv: base,
      platform: process.platform,
    })
    expect(env.AGENT_STUDIO_NODE_ID).toBeUndefined()
    expect(env.AGENT_STUDIO_TOKEN).toBeUndefined()
    expect(env.KEEP).toBe('1')
    expect((env.PATH ?? env.Path ?? '').split(sep)).toEqual([
      '/user/bin',
      '/preset/bin',
      '/inh/a',
      '/inh/b',
    ])
  })
})

describe('CliAvailability', () => {
  const posixOnly = it.skipIf(process.platform === 'win32')

  posixOnly(
    'probes built-ins, aliases (with hint inheritance and env.PATH), and unverifiable commands',
    async () => {
      const userBin = makeDir()
      const presetBin = makeDir()
      writeExecutable(userBin, 'kimi')
      writeExecutable(presetBin, 'team-wrapper')
      const builtinKimi = makePreset({
        id: 'kimi',
        display_name: 'Kimi Code',
        command: 'kimi',
        is_builtin: true,
      })
      const builtinClaude = makePreset({
        id: 'claude',
        display_name: 'Claude Code',
        command: 'claude',
        is_builtin: true,
      })
      const alias = makePreset({
        id: 'team-claude',
        base_preset_id: 'claude',
        command: 'team-wrapper',
        args: ['--profile', 'fast'],
        env: { FOO: '1', PATH: presetBin },
      })
      const missingAlias = makePreset({
        id: 'team-codex',
        base_preset_id: 'codex',
        command: 'missing-wrapper',
      })
      const blank = makePreset({ id: 'blank', command: '   ' })
      const availability = new CliAvailability({
        getUserPath: async () => userBin,
        env: () => ({ PATH: '' }),
        platform: process.platform,
      })

      expect(availability.decoratePresets([builtinClaude])[0]).toMatchObject({
        install_hint: CLI_INSTALL_HINTS.claude,
      })
      expect(availability.decoratePresets([builtinClaude])[0]?.installed).toBeUndefined()

      const { presets } = await availability.refreshPresets([
        builtinKimi,
        builtinClaude,
        alias,
        missingAlias,
        blank,
      ])
      const byId = Object.fromEntries(presets.map((p) => [p.id, p]))
      expect(byId.kimi).toMatchObject({ installed: true, install_hint: CLI_INSTALL_HINTS.kimi })
      expect(byId.claude).toMatchObject({
        installed: false,
        install_hint: CLI_INSTALL_HINTS.claude,
      })
      expect(byId['team-claude']).toMatchObject({
        installed: true,
        install_hint: CLI_INSTALL_HINTS.claude,
      })
      expect(byId['team-codex']).toMatchObject({
        installed: false,
        install_hint: CLI_INSTALL_HINTS.codex,
      })
      expect(byId.blank?.installed).toBe(true)

      await expect(
        availability.assertNodeCliInstalled({ preset: builtinClaude, presets: [builtinClaude] })
      ).rejects.toMatchObject({
        code: CLI_NOT_INSTALLED_CODE,
        install_hint: CLI_INSTALL_HINTS.claude,
      })
      await expect(
        availability.assertNodeCliInstalled({ preset: alias, presets: [alias] })
      ).resolves.toBeUndefined()
    }
  )

  posixOnly(
    'honors startup_command tokens, inline PATH, and treats shell builtins as unverifiable',
    async () => {
      const bin = makeDir()
      writeExecutable(bin, 'mycli')
      const availability = new CliAvailability({
        getUserPath: async () => '',
        env: () => ({ PATH: '' }),
        platform: process.platform,
      })
      await expect(
        availability.assertNodeCliInstalled({
          startupCommand: `PATH=${bin}:$PATH mycli --go`,
          presets: [],
          cwd: bin,
        })
      ).resolves.toBeUndefined()
      await expect(
        availability.assertNodeCliInstalled({
          startupCommand: 'cd /tmp && missing-cli',
          presets: [],
          cwd: bin,
        })
      ).resolves.toBeUndefined()
      await expect(
        availability.assertNodeCliInstalled({
          startupCommand: 'PATH=$CUSTOM_BIN missing-cli',
          presets: [],
          cwd: bin,
        })
      ).resolves.toBeUndefined()
      await expect(
        availability.assertNodeCliInstalled({
          startupCommand: 'claude --resume',
          presets: [
            makePreset({
              id: 'claude',
              command: 'claude',
              is_builtin: true,
              display_name: 'Claude',
            }),
          ],
          cwd: bin,
        })
      ).rejects.toBeInstanceOf(CliNotInstalledError)
    }
  )

  posixOnly(
    'caches list probes for a short TTL, bypasses on refresh, and ignores stale refresh races',
    async () => {
      const bin = makeDir()
      let now = 1000
      const getUserPath = vi.fn(async () => bin)
      const availability = new CliAvailability({
        getUserPath,
        env: () => ({ PATH: '' }),
        platform: process.platform,
        ttlMs: 5000,
        now: () => now,
      })
      const codex = makePreset({ id: 'codex', command: 'codex', is_builtin: true })
      expect((await availability.refreshPresets([codex])).presets[0]?.installed).toBe(false)

      writeExecutable(bin, 'codex')
      now += 4000
      expect((await availability.refreshPresets([codex])).presets[0]?.installed).toBe(false)
      now += 2000
      const afterTtl = await availability.refreshPresets([codex])
      expect(afterTtl.presets[0]?.installed).toBe(true)
      expect(afterTtl.changed).toBe(true)

      // refresh bypasses TTL and forces login PATH re-discovery.
      rmSync(join(bin, 'codex'))
      now += 100
      expect((await availability.refreshPresets([codex])).presets[0]?.installed).toBe(true)
      const refreshed = await availability.refreshPresets([codex], { refresh: true })
      expect(refreshed.presets[0]?.installed).toBe(false)
      expect(getUserPath).toHaveBeenLastCalledWith({ force: true })

      // Start-time assertion never trusts a stale negative cache entry.
      expect((await availability.refreshPresets([codex])).presets[0]?.installed).toBe(false)
      writeExecutable(bin, 'codex')
      await expect(
        availability.assertNodeCliInstalled({ preset: codex, presets: [codex] })
      ).resolves.toBeUndefined()

      // A slow earlier refresh must not overwrite a newer refresh result.
      let releaseSlow = () => {}
      const slow = new Promise<string>((resolve) => {
        releaseSlow = () => resolve('')
      })
      let call = 0
      const racing = new CliAvailability({
        getUserPath: () => {
          call += 1
          return call === 1 ? slow : Promise.resolve(bin)
        },
        env: () => ({ PATH: '' }),
        platform: process.platform,
      })
      const first = racing.refreshPresets([codex])
      const second = await racing.refreshPresets([codex])
      expect(second.presets[0]?.installed).toBe(true)
      releaseSlow()
      const firstResult = await first
      expect(firstResult.changed).toBe(false)
      expect(racing.decoratePresets([codex])[0]?.installed).toBe(true)
    }
  )

  it('maps every built-in preset id to its PUBLIC_CLI_CAPABILITIES command', () => {
    for (const id of BUILTIN_PRESET_IDS) {
      expect(PUBLIC_CLI_CAPABILITIES[id]?.command).toBeTruthy()
    }
  })

  it('keeps preset commands containing spaces intact (verbatim spawn parity)', async () => {
    const dir = makeDir()
    const spacedDir = join(dir, 'My Tools')
    mkdirSync(spacedDir)
    const exe = join(spacedDir, process.platform === 'win32' ? 'my cli.cmd' : 'my cli')
    writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n')
    if (process.platform !== 'win32') chmodSync(exe, 0o755)
    const preset = makePreset({ id: 'spaced', base_preset_id: 'claude', command: exe })
    const availability = new CliAvailability({
      getUserPath: async () => '',
      env: () => ({ PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' }),
    })
    expect((await availability.refreshPresets([preset])).presets[0]?.installed).toBe(true)
    await expect(
      availability.assertNodeCliInstalled({ preset, presets: [preset] })
    ).resolves.toBeUndefined()
  })

  it('treats ~, $VAR, attached shell operators, subshells, and builtins in startup_command safely', async () => {
    const home = makeDir()
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    const bin = join(home, 'bin')
    mkdirSync(bin)
    writeFakeExecutableCrossPlatform(bin, 'home-cli')
    const shellResolve = vi.fn(async () => false)
    const availability = new CliAvailability({
      getUserPath: async () => '',
      env: () => ({ PATH: '' }),
      shellResolve,
    })
    const check = (startupCommand: string) =>
      availability.assertNodeCliInstalled({ startupCommand, presets: [], cwd: home })
    await expect(check('~/bin/home-cli --go')).resolves.toBeUndefined()
    await expect(check('$HOME/bin/missing --go')).resolves.toBeUndefined()
    await expect(check('(cd /work && missing-cli)')).resolves.toBeUndefined()
    await expect(check('pushd /work && missing-cli')).resolves.toBeUndefined()
    await expect(check('noglob missing-cli -p "hi?"')).resolves.toBeUndefined()
    await expect(check('missing-cli; echo hi')).rejects.toMatchObject({
      code: CLI_NOT_INSTALLED_CODE,
      command: 'missing-cli',
    })
    await expect(check('missing-cli&&echo hi')).rejects.toMatchObject({ command: 'missing-cli' })
  })

  it('falls back to the login shell for startup_command functions/aliases and keeps fallback hints', async () => {
    const home = makeDir()
    const makeAvailability = (result: boolean | null) =>
      new CliAvailability({
        getUserPath: async () => '',
        env: () => ({ PATH: '' }),
        shellResolve: vi.fn(async () => result),
      })
    await expect(
      makeAvailability(true).assertNodeCliInstalled({
        startupCommand: 'nvm use 22',
        presets: [],
        cwd: home,
      })
    ).resolves.toBeUndefined()
    await expect(
      makeAvailability(null).assertNodeCliInstalled({
        startupCommand: 'rc-wrapper --go',
        presets: [],
        cwd: home,
      })
    ).resolves.toBeUndefined()
    await expect(
      makeAvailability(false).assertNodeCliInstalled({
        launch: { command: '/bin/sh', env: {}, brand: 'claude' },
        startupCommand: 'missing-wrapper --other',
        presets: [],
        cwd: home,
        label: 'team-claude',
      })
    ).rejects.toMatchObject({
      code: CLI_NOT_INSTALLED_CODE,
      install_hint: CLI_INSTALL_HINTS.claude,
    })
  })

  it('expands leading ~/ per inline PATH segment and treats ~user as unverifiable', async () => {
    const home = makeDir()
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    const bin = join(home, 'my-bin')
    mkdirSync(bin)
    writeFakeExecutableCrossPlatform(bin, 'mycli')
    const emptyBin = join(home, 'empty-bin')
    mkdirSync(emptyBin)
    const shellResolve = vi.fn<typeof resolveInLoginShell>(async () => false)
    const availability = new CliAvailability({
      getUserPath: async () => '',
      env: () => ({ PATH: '' }),
      shellResolve,
    })
    const sep = process.platform === 'win32' ? ';' : ':'
    const pathVar = process.platform === 'win32' ? '%PATH%' : '$PATH'
    const check = (startupCommand: string) =>
      availability.assertNodeCliInstalled({ startupCommand, presets: [], cwd: home })

    await expect(check(`PATH=~/my-bin${sep}${pathVar} mycli`)).resolves.toBeUndefined()
    expect(shellResolve).not.toHaveBeenCalled()
    await expect(check(`PATH=~someone/bin${sep}${pathVar} mycli`)).resolves.toBeUndefined()
    await expect(check('~someone/bin/mycli')).resolves.toBeUndefined()
    expect(shellResolve).not.toHaveBeenCalled()

    await expect(check(`PATH=~/empty-bin${sep}${pathVar} missing-cli`)).rejects.toMatchObject({
      code: CLI_NOT_INSTALLED_CODE,
    })
    const passedEnv = shellResolve.mock.calls[0]?.[1] as NodeJS.ProcessEnv
    const passedPath = passedEnv.PATH ?? passedEnv.Path ?? ''
    expect(passedPath.split(sep)[0]).toBe(emptyBin)
    // Windows temporary paths may contain short names such as RUNNER~1.
    expect(passedPath.split(sep)).not.toContainEqual(expect.stringMatching(/^~(?:[\\/]|$)/))
    expect(shellResolve.mock.calls[0]?.[3]).toEqual({ cwd: home })
  })

  it('probes -lic and -ic in parallel for bash/zsh/ksh with cwd, failing open on timeout/ENOENT', async () => {
    const exitError = (code: unknown, killed = false) =>
      Object.assign(new Error('x'), { code, killed })
    const makeExec = (byFlag: Record<string, Error | null>) => {
      const calls: Array<{ file: string; flag: string; cwd?: string }> = []
      const exec: ShellExecFile = (file, args, options, cb) => {
        calls.push({ file, flag: args[0] ?? '', cwd: options.cwd })
        queueMicrotask(() => cb(byFlag[args[0] ?? ''] ?? null))
      }
      return { exec, calls }
    }
    const env = { SHELL: '/bin/zsh', PATH: '' }
    const loginOnly = makeExec({ '-lic': null, '-ic': exitError(1) })
    expect(
      await resolveInLoginShell('nvm', env, 'linux', { cwd: '/work/dir', exec: loginOnly.exec })
    ).toBe(true)
    expect(loginOnly.calls).toEqual([
      { file: '/bin/zsh', flag: '-lic', cwd: '/work/dir' },
      { file: '/bin/zsh', flag: '-ic', cwd: '/work/dir' },
    ])

    const bothMissing = makeExec({ '-lic': exitError(1), '-ic': exitError(1) })
    expect(await resolveInLoginShell('nope', env, 'linux', { exec: bothMissing.exec })).toBe(false)

    const oneTimeout = makeExec({ '-lic': exitError(1), '-ic': exitError(null, true) })
    expect(await resolveInLoginShell('slow', env, 'linux', { exec: oneTimeout.exec })).toBeNull()

    const missingCwd = makeExec({ '-lic': exitError('ENOENT'), '-ic': exitError('ENOENT') })
    expect(
      await resolveInLoginShell('x', env, 'linux', { cwd: '/no/such/dir', exec: missingCwd.exec })
    ).toBeNull()

    const plainSh = makeExec({ '-ic': exitError(1) })
    expect(
      await resolveInLoginShell('x', { SHELL: '/bin/sh', PATH: '' }, 'linux', {
        exec: plainSh.exec,
      })
    ).toBe(false)
    expect(plainSh.calls.map((c) => c.flag)).toEqual(['-ic'])
  })

  it('makes an overlapping non-forced preset.list wait for an in-flight forced refresh', async () => {
    const bin = makeDir()
    writeFakeExecutableCrossPlatform(bin, 'codex')
    let releaseForced = () => {}
    const forcedPath = new Promise<string>((resolve) => {
      releaseForced = () => resolve(bin)
    })
    let currentPath = ''
    const availability = new CliAvailability({
      getUserPath: (opts) => {
        if (!opts?.force) return Promise.resolve(currentPath)
        return forcedPath.then((p) => {
          currentPath = p
          return p
        })
      },
      env: () => ({ PATH: '' }),
    })
    const codex = makePreset({ id: 'codex', command: 'codex', is_builtin: true })
    let table = [codex]
    const forced = availability.refreshPresets(() => table, { refresh: true })
    const plain = availability.refreshPresets(() => table)
    // A preset saved while the login shell probe is running is included in both results.
    table = [codex, makePreset({ id: 'node-fake', command: process.execPath })]
    releaseForced()
    const [forcedResult, plainResult] = await Promise.all([forced, plain])
    expect(forcedResult.changed).toBe(true)
    expect(forcedResult.presets.map((p) => [p.id, p.installed])).toEqual([
      ['codex', true],
      ['node-fake', true],
    ])
    expect(plainResult.presets.map((p) => [p.id, p.installed])).toEqual([
      ['codex', true],
      ['node-fake', true],
    ])
    expect(availability.decoratePresets(table).every((p) => p.installed === true)).toBe(true)
  })
})

const writeFakeExecutableCrossPlatform = (dir: string, base: string) => {
  const file = join(dir, process.platform === 'win32' ? `${base}.cmd` : base)
  writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n')
  if (process.platform !== 'win32') chmodSync(file, 0o755)
  return file
}

describe('discoverUserPath({ force })', () => {
  const loadDiscovery = async () => {
    vi.resetModules()
    const exec =
      vi.fn<
        (
          file: string,
          args: string[],
          options: { timeout: number; env: NodeJS.ProcessEnv }
        ) => Promise<{ stdout: string; stderr: string }>
      >()
    vi.doMock('node:child_process', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:child_process')>()),
      execFile: Object.assign(vi.fn(), { [promisify.custom]: exec }),
    }))
    const home = makeDir()
    const inheritedBin = makeDir()
    vi.stubEnv('HOME', home)
    vi.stubEnv('SHELL', '/synthetic/login-shell')
    vi.stubEnv('PATH', inheritedBin)
    const { discoverUserPath } = await import('../../src/kernel/paths.ts')
    return { discoverUserPath, exec, inheritedBin }
  }
  const shellOutput = (stdout: string) => ({ stdout, stderr: '' })

  afterEach(() => {
    vi.doUnmock('node:child_process')
    vi.useRealTimers()
  })

  it.skipIf(process.platform === 'win32')(
    'caches login PATH until force re-runs shell discovery',
    async () => {
      const { discoverUserPath, exec } = await loadDiscovery()
      const dirA = makeDir()
      const dirB = makeDir()
      exec.mockResolvedValueOnce(shellOutput(dirA)).mockResolvedValueOnce(shellOutput(dirB))
      expect((await discoverUserPath()).split(delimiter)).toContain(dirA)
      const cached = (await discoverUserPath()).split(delimiter)
      expect(cached).toContain(dirA)
      expect(cached).not.toContain(dirB)
      const forced = (await discoverUserPath({ force: true })).split(delimiter)
      expect(forced).toContain(dirB)
      expect((await discoverUserPath()).split(delimiter)).toContain(dirB)
      expect(exec).toHaveBeenCalledTimes(2)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'dedupes concurrent non-forced login shell discoveries',
    async () => {
      const { discoverUserPath, exec } = await loadDiscovery()
      const dirA = makeDir()
      const gate = Promise.withResolvers<{ stdout: string; stderr: string }>()
      exec.mockReturnValueOnce(gate.promise)
      const reads = [discoverUserPath(), discoverUserPath(), discoverUserPath()]
      expect(exec).toHaveBeenCalledTimes(1)
      gate.resolve(shellOutput(dirA))
      const results = await Promise.all(reads)
      expect(results.every((p) => p.split(delimiter).includes(dirA))).toBe(true)
      expect(exec).toHaveBeenCalledTimes(1)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'does not let a delayed boot discovery overwrite a newer forced PATH',
    async () => {
      const { discoverUserPath, exec } = await loadDiscovery()
      const dirA = makeDir()
      const dirB = makeDir()
      const boot = Promise.withResolvers<{ stdout: string; stderr: string }>()
      exec.mockReturnValueOnce(boot.promise).mockResolvedValueOnce(shellOutput(dirB))
      const initial = discoverUserPath()
      const refreshed = await discoverUserPath({ force: true })
      expect(refreshed.split(delimiter)).toContain(dirB)
      boot.resolve(shellOutput(dirA))
      expect(await initial).toBe(refreshed)
      expect(await discoverUserPath()).toBe(refreshed)
      expect(exec).toHaveBeenCalledTimes(2)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'follows the newest overlapping forced discovery even when the older one finishes first',
    async () => {
      const { discoverUserPath, exec } = await loadDiscovery()
      const dirA = makeDir()
      const dirB = makeDir()
      const dirC = makeDir()
      const first = Promise.withResolvers<{ stdout: string; stderr: string }>()
      const second = Promise.withResolvers<{ stdout: string; stderr: string }>()
      exec
        .mockResolvedValueOnce(shellOutput(dirA))
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
      await discoverUserPath()
      const older = discoverUserPath({ force: true })
      const newest = discoverUserPath({ force: true })
      const plain = discoverUserPath()
      first.resolve(shellOutput(dirB))
      await Promise.resolve()
      const later = discoverUserPath()
      second.resolve(shellOutput(dirC))
      const paths = await Promise.all([older, newest, plain, later])
      expect(paths.every((path) => path.split(delimiter).includes(dirC))).toBe(true)
      expect(await discoverUserPath()).toBe(paths[1])
      expect(exec).toHaveBeenCalledTimes(3)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'keeps default availability and launch preflight on the newest forced PATH',
    async () => {
      const { discoverUserPath, exec } = await loadDiscovery()
      const { createDefaultCliAvailability } = await import(
        '../../src/kernel/service-cli-availability.ts'
      )
      const initialBin = makeDir()
      const installedBin = makeDir()
      const older = Promise.withResolvers<{ stdout: string; stderr: string }>()
      const newest = Promise.withResolvers<{ stdout: string; stderr: string }>()
      exec
        .mockResolvedValueOnce(shellOutput(initialBin))
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newest.promise)
      const availability = createDefaultCliAvailability(discoverUserPath())
      const preset = makePreset({ id: 'studio-test-login-path-cli' })
      expect((await availability.refreshPresets([preset])).presets[0]?.installed).toBe(false)
      const first = availability.refreshPresets([preset], { refresh: true })
      const second = availability.refreshPresets([preset], { refresh: true })
      const list = availability.refreshPresets([preset])
      const check = availability.assertNodeCliInstalled({ preset, presets: [preset] })

      writeExecutable(installedBin, preset.command)
      newest.resolve(shellOutput(installedBin))
      expect((await second).presets[0]?.installed).toBe(true)
      expect((await list).presets[0]?.installed).toBe(true)
      await expect(check).resolves.toBeUndefined()
      older.resolve(shellOutput(initialBin))
      expect((await first).presets[0]?.installed).toBe(true)
      expect((await availability.refreshPresets([preset])).presets[0]?.installed).toBe(true)
      expect((await availability.getUserPath()).split(delimiter)).toContain(installedBin)
      expect(exec).toHaveBeenCalledTimes(3)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'falls back to inherited PATH when the 2500ms login shell timeout expires',
    async () => {
      const { discoverUserPath, exec, inheritedBin } = await loadDiscovery()
      vi.useFakeTimers()
      exec.mockImplementationOnce(
        (_file, _args, { timeout }) =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error('shell timed out')), timeout)
          })
      )
      const done = vi.fn()
      const pending = discoverUserPath().then(done)
      expect(exec).toHaveBeenCalledExactlyOnceWith(
        '/synthetic/login-shell',
        ['-ilc', 'printf "%s" "$PATH"'],
        expect.objectContaining({ timeout: 2500 })
      )
      await vi.advanceTimersByTimeAsync(2499)
      expect(done).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(done.mock.calls[0]?.[0].split(delimiter)).toContain(inheritedBin)
      expect(await discoverUserPath()).toBe(done.mock.calls[0]?.[0])
      expect(exec).toHaveBeenCalledTimes(1)
    }
  )
})
