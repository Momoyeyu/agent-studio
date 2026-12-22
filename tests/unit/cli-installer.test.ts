import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findNvmNodeBins, listCommonCliBinDirs } from '../../src/kernel/cli-bin-dirs.ts'
import {
  attachInstallOutputCapture,
  buildCliInstallEnv,
  buildCliInstallSpawn,
  killPosixInstallGroup,
  MAX_INSTALL_CAPTURE_CHARS,
  summarizeInstallOutput,
} from '../../src/kernel/cli-install-process.ts'
import {
  CLI_INSTALL_INVALID_ACTION_CODE,
  CLI_INSTALL_TIMEOUT_MS,
  CLI_INSTALL_UNSUPPORTED_CODE,
  CliInstaller,
  type CliInstallerDeps,
} from '../../src/kernel/cli-installer.ts'
import { findCliExecutable } from '../../src/kernel/cli-probe.ts'
import type { CliInstallJob, CommandPreset } from '../../src/shared/types.ts'

const dirs: string[] = []
const makeDir = (prefix = 'studio-cli-installer-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const writeExecutable = (dir: string, name: string) => {
  mkdirSync(dir, { recursive: true })
  const windows = process.platform === 'win32'
  const file = join(dir, windows ? `${name}.cmd` : name)
  writeFileSync(file, windows ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n')
  if (!windows) chmodSync(file, 0o755)
  return file
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly kill = vi.fn(() => true)
  constructor(readonly pid = 4321) {
    super()
  }
  close(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end()
    this.stderr.end()
    this.emit('close', code, signal)
  }
}

interface SpawnCall {
  file: string
  args: readonly string[]
  options: SpawnOptions
  child: FakeChild
}

const makeHarness = (overrides: Partial<CliInstallerDeps> = {}) => {
  const calls: SpawnCall[] = []
  const broadcasts: CliInstallJob[] = []
  const jobs = new Map<string, boolean>()
  const refreshAvailability = vi.fn(async () =>
    [...jobs.entries()].map(([id, installed]) => ({ id, installed }) as unknown as CommandPreset)
  )
  const syncRuntime = vi.fn()
  const getUserPath = vi.fn(async () => '/user/bin')
  const spawn = vi.fn((file: string, args: readonly string[], options: SpawnOptions) => {
    const child = new FakeChild(5000 + calls.length)
    calls.push({ file, args, options, child })
    return child as unknown as ChildProcess
  })
  let now = 1_000
  const installer = new CliInstaller({
    getUserPath,
    refreshAvailability,
    broadcast: (job) => broadcasts.push(job),
    syncRuntime,
    isPresetInstalled: async (id) => jobs.get(id) === true,
    env: () => ({ PATH: '/inh/bin', HOME: '/home/tester' }),
    platform: 'linux',
    now: () => now,
    spawn,
    killPosixGroup: vi.fn(),
    killWindowsTree: vi.fn(async () => undefined),
    bashExists: () => true,
    ...overrides,
  })
  return {
    installer,
    calls,
    broadcasts,
    jobs,
    refreshAvailability,
    syncRuntime,
    getUserPath,
    spawn,
    setNow: (value: number) => {
      now = value
    },
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('listCommonCliBinDirs & forced PATH discovery of install dirs', () => {
  it('includes ~/.local/bin, ~/.kimi-code/bin, and ~/.opencode/bin on POSIX and Windows', () => {
    const home = makeDir()
    mkdirSync(join(home, '.nvm', 'versions', 'node', 'v20.1.0'), { recursive: true })
    mkdirSync(join(home, '.nvm', 'versions', 'node', 'v22.3.1'), { recursive: true })
    expect(findNvmNodeBins(home)).toEqual([
      join(home, '.nvm', 'versions', 'node', 'v22.3.1', 'bin'),
      join(home, '.nvm', 'versions', 'node', 'v20.1.0', 'bin'),
    ])

    const posix = listCommonCliBinDirs({ platform: 'darwin', home, env: {} })
    expect(posix.slice(0, 3)).toEqual([
      join(home, '.local', 'bin'),
      join(home, '.kimi-code', 'bin'),
      join(home, '.opencode', 'bin'),
    ])
    expect(posix).toContain('/opt/homebrew/bin')

    const win = listCommonCliBinDirs({
      platform: 'win32',
      home,
      env: { APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local') },
    })
    expect(win).toContain(join(home, 'Roaming', 'npm'))
    expect(win).toContain(join(home, '.local', 'bin'))
    expect(win).toContain(join(home, '.kimi-code', 'bin'))
    expect(win).toContain(join(home, '.opencode', 'bin'))
  })

  it.skipIf(process.platform === 'win32')(
    'discovers CLIs installed into ~/.local/bin, ~/.kimi-code/bin, and ~/.opencode/bin after boot',
    async () => {
      vi.resetModules()
      const home = makeDir('studio-cli-home-')
      const emptyBin = makeDir('studio-cli-login-bin-')
      const shell = join(home, 'fake-shell.sh')
      writeFileSync(shell, `#!/bin/sh\nprintf "%s" "${emptyBin}"\n`)
      chmodSync(shell, 0o755)
      vi.stubEnv('HOME', home)
      vi.stubEnv('SHELL', shell)
      vi.stubEnv('PATH', emptyBin)
      const { discoverUserPath } = await import('../../src/kernel/paths.ts')

      const boot = await discoverUserPath()
      expect(boot.split(delimiter)).not.toContain(join(home, '.opencode', 'bin'))

      const claude = writeExecutable(join(home, '.local', 'bin'), 'claude')
      const kimi = writeExecutable(join(home, '.kimi-code', 'bin'), 'kimi')
      const opencode = writeExecutable(join(home, '.opencode', 'bin'), 'opencode')
      const forced = await discoverUserPath({ force: true })
      const env = { PATH: forced }
      expect(findCliExecutable('claude', env, 'linux')).toBe(claude)
      expect(findCliExecutable('kimi', env, 'linux')).toBe(kimi)
      expect(findCliExecutable('opencode', env, 'linux')).toBe(opencode)
    }
  )
})

describe('buildCliInstallEnv', () => {
  it('strips host agent markers, injects non-interactive flags, and keeps proxies and HOME', () => {
    const env = buildCliInstallEnv({
      userPath: '/user/a:/user/b',
      platform: 'linux',
      baseEnv: {
        PATH: '/inh/bin',
        HOME: '/home/tester',
        USERPROFILE: '/home/tester',
        AGENT_STUDIO_TOKEN: 'secret',
        AGENT_STUDIO_NODE_ID: 'n-1',
        AGENT_STUDIO_ANYTHING: 'x',
        CLAUDECODE: '1',
        CLAUDE_CODE_CHILD_SESSION: '1',
        CLAUDE_CODE_UNLISTED_FUTURE_FLAG: '1',
        NO_COLOR: '1',
        TERM: 'xterm-256color',
        CI: 'false',
        HTTP_PROXY: 'http://proxy.example.com:8080',
        https_proxy: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7891',
        no_proxy: 'localhost,127.0.0.1',
        NO_PROXY: 'localhost',
        KEEP_ME: 'yes',
      },
    })
    for (const key of Object.keys(env)) {
      expect(key).not.toMatch(/^AGENT_STUDIO_/i)
      expect(key).not.toMatch(/^CLAUDE_CODE_/i)
      expect(key.toUpperCase()).not.toBe('CLAUDECODE')
      expect(key.toUpperCase()).not.toBe('NO_COLOR')
    }
    expect(env).toMatchObject({
      CI: '1',
      NONINTERACTIVE: '1',
      npm_config_yes: 'true',
      TERM: 'dumb',
      HOME: '/home/tester',
      USERPROFILE: '/home/tester',
      HTTP_PROXY: 'http://proxy.example.com:8080',
      https_proxy: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
      no_proxy: 'localhost,127.0.0.1',
      NO_PROXY: 'localhost',
      KEEP_ME: 'yes',
    })
    expect(env.PATH).toBe('/user/a:/user/b:/inh/bin')
  })

  it('replaces Windows env keys case-insensitively', () => {
    const env = buildCliInstallEnv({
      userPath: 'C:\\Users\\t\\.local\\bin',
      platform: 'win32',
      baseEnv: { Path: 'C:\\Windows', Term: 'xterm', USERPROFILE: 'C:\\Users\\t' },
    })
    expect(env.Path).toBe('C:\\Users\\t\\.local\\bin;C:\\Windows')
    expect(env.TERM).toBe('dumb')
    expect(env.Term).toBeUndefined()
    expect(env.USERPROFILE).toBe('C:\\Users\\t')
  })
})

describe('buildCliInstallSpawn', () => {
  const env = { PATH: '/usr/bin' }

  it('uses /bin/bash -c with detached process group on POSIX, falling back to /bin/sh', () => {
    const recipe = {
      command: 'curl -fsSL https://claude.ai/install.sh | bash',
      runner: 'shell' as const,
    }
    const bash = buildCliInstallSpawn({ recipe, env, platform: 'darwin', bashExists: () => true })
    expect(bash.file).toBe('/bin/bash')
    expect(bash.args).toEqual(['-c', recipe.command])
    expect(bash.options).toMatchObject({
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    })
    const sh = buildCliInstallSpawn({ recipe, env, platform: 'linux', bashExists: () => false })
    expect(sh.file).toBe('/bin/sh')
    expect(sh.args).toEqual(['-c', recipe.command])
  })

  it('uses powershell.exe or cmd.exe on Windows with windowsHide and no detached', () => {
    const ps = buildCliInstallSpawn({
      recipe: { command: 'irm https://claude.ai/install.ps1 | iex', runner: 'powershell' },
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      platform: 'win32',
    })
    expect(ps.file).toBe('powershell.exe')
    expect(ps.args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'irm https://claude.ai/install.ps1 | iex',
    ])
    expect(ps.options.windowsHide).toBe(true)
    expect(ps.options.detached).toBeUndefined()
    expect(ps.options.stdio).toEqual(['ignore', 'pipe', 'pipe'])

    const cmd = buildCliInstallSpawn({
      recipe: { command: 'claude update', runner: 'shell' },
      env: { COMSPEC: 'D:\\cmd.exe' },
      platform: 'win32',
    })
    expect(cmd.file).toBe('D:\\cmd.exe')
    expect(cmd.args).toEqual(['/d', '/s', '/c', 'claude update'])
    expect(
      buildCliInstallSpawn({
        recipe: { command: 'x', runner: 'shell' },
        env: {},
        platform: 'win32',
      }).file
    ).toBe('cmd.exe')
  })
})

describe('summarizeInstallOutput & capture cap', () => {
  it('strips ANSI, renders carriage returns, keeps <=25 lines and <=2000 chars', () => {
    const esc = '\u001b'
    const lines = Array.from({ length: 40 }, (_, i) => `${esc}[32mline-${i}${esc}[0m`)
    const out = summarizeInstallOutput(`\n${lines.join('\n')}\nprogress 1\rprogress 2\n\n`)
    const resultLines = out.split('\n')
    expect(resultLines).toHaveLength(25)
    expect(resultLines[0]).toBe('line-16')
    expect(resultLines.at(-1)).toBe('progress 2')
    expect(out).not.toContain(esc)

    const long = summarizeInstallOutput(
      Array.from({ length: 20 }, () => 'x'.repeat(300)).join('\n')
    )
    expect(long.length).toBeLessThanOrEqual(2000)
    const emoji = summarizeInstallOutput(`${'a'.repeat(1999)}😀b`)
    expect(emoji.length).toBeLessThanOrEqual(2000)
    expect(emoji.charCodeAt(0)).not.toBeGreaterThanOrEqual(0xdc00)
  })

  it('bounds merged stdout+stderr capture to ~16 KiB and decodes split UTF-8 chunks', async () => {
    const child = new FakeChild()
    let latest = ''
    attachInstallOutputCapture(child as unknown as ChildProcess, (text) => {
      latest = text
    })
    await flush()
    child.stdout.write(`HEAD-MARKER\n${'a'.repeat(40 * 1024)}\n`)
    const emoji = Buffer.from('😀TAIL-MARKER\n', 'utf8')
    child.stderr.write(emoji.subarray(0, 2))
    child.stderr.write(emoji.subarray(2))
    await flush()
    expect(latest.length).toBeLessThanOrEqual(MAX_INSTALL_CAPTURE_CHARS)
    expect(latest).not.toContain('HEAD-MARKER')
    expect(latest.endsWith('😀TAIL-MARKER\n')).toBe(true)
    expect(latest).not.toContain('\ufffd')
  })
})

describe('CliInstaller validation & idempotency', () => {
  it('rejects non-built-in ids (aliases, unknown, prototype keys, non-strings) with 400 code', async () => {
    const { installer, spawn } = makeHarness()
    for (const id of ['team-claude', 'unknown', 'toString', '__proto__', '', '   ', 42, null]) {
      await expect(installer.start({ id, action: 'install' })).rejects.toMatchObject({
        code: CLI_INSTALL_UNSUPPORTED_CODE,
      })
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('rejects invalid action values and treats null/undefined as omitted', async () => {
    const { installer } = makeHarness()
    for (const action of ['remove', '', 123, {}, true]) {
      await expect(installer.start({ id: 'codex', action })).rejects.toMatchObject({
        code: CLI_INSTALL_INVALID_ACTION_CODE,
      })
    }
    const job = await installer.start({ id: 'codex', action: null })
    expect(job).toMatchObject({ preset_id: 'codex', action: 'install', status: 'running' })
    installer.dispose()
  })

  it('picks update when installed and install otherwise when action is omitted', async () => {
    const { installer, jobs } = makeHarness()
    jobs.set('claude', true)
    const updateJob = await installer.start({ id: 'claude' })
    expect(updateJob).toMatchObject({ action: 'update', command: 'claude update' })
    const installJob = await installer.start({ id: 'kimi' })
    expect(installJob).toMatchObject({
      action: 'install',
      command: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    })
    installer.dispose()
  })

  it('dedupes concurrent same-id starts (including during the async default-action probe)', async () => {
    let releaseProbe = () => {}
    const gate = new Promise<void>((r) => {
      releaseProbe = r
    })
    const { installer, spawn, broadcasts } = makeHarness({
      isPresetInstalled: async () => {
        await gate
        return false
      },
    })
    const first = installer.start({ id: 'gemini' })
    const second = installer.start({ id: 'gemini' })
    releaseProbe()
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(broadcasts).toHaveLength(1)
    const third = await installer.start({ id: 'gemini', action: 'update' })
    expect(third.started_at).toBe(a.started_at)
    expect(third.action).toBe('install')
    await flush()
    expect(spawn).toHaveBeenCalledTimes(1)
    installer.dispose()
  })
})

describe('CliInstaller lifecycle', () => {
  it('broadcasts running -> succeeded, forces availability refresh, and syncs Skill on exit 0', async () => {
    const {
      installer,
      calls,
      broadcasts,
      jobs,
      refreshAvailability,
      syncRuntime,
      getUserPath,
      setNow,
    } = makeHarness()
    const started = await installer.start({ id: 'claude', action: 'install' })
    expect(started).toEqual({
      preset_id: 'claude',
      action: 'install',
      status: 'running',
      command: 'curl -fsSL https://claude.ai/install.sh | bash',
      started_at: 1_000,
    })
    await flush()
    expect(getUserPath).toHaveBeenCalledWith({ force: true })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.file).toBe('/bin/bash')
    expect(calls[0]?.options.env).toMatchObject({ CI: '1', NONINTERACTIVE: '1', TERM: 'dumb' })
    expect(calls[0]?.options.env?.AGENT_STUDIO_TOKEN).toBeUndefined()

    calls[0]?.child.stdout.write('downloading...\n')
    calls[0]?.child.stderr.write('\u001b[33mwarn\u001b[0m\ndone\n')
    jobs.set('claude', true)
    setNow(5_000)
    calls[0]?.child.close(0)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(2))

    expect(refreshAvailability).toHaveBeenCalledTimes(1)
    expect(syncRuntime).toHaveBeenCalledTimes(1)
    expect(broadcasts.map((b) => b.status)).toEqual(['running', 'succeeded'])
    expect(broadcasts[1]).toMatchObject({
      preset_id: 'claude',
      status: 'succeeded',
      started_at: 1_000,
      finished_at: 5_000,
      output: 'downloading...\nwarn\ndone',
    })
    expect(broadcasts[1]?.error).toBeUndefined()

    const listed = installer.list()
    expect(listed).toEqual([broadcasts[1]])
    listed[0]!.status = 'failed'
    expect(installer.list()[0]?.status).toBe('succeeded')

    // A finished job no longer blocks a fresh run for the same preset.
    const again = await installer.start({ id: 'claude' })
    expect(again.action).toBe('update')
    installer.dispose()
  })

  it('fails when the script exits 0 but the CLI is still not detected on PATH (no false success)', async () => {
    const { installer, calls, broadcasts, jobs, refreshAvailability, syncRuntime } = makeHarness()
    jobs.set('opencode', false)
    await installer.start({ id: 'opencode', action: 'install' })
    await flush()
    calls[0]?.child.stdout.write('installed to ~/.opencode/bin\n')
    calls[0]?.child.close(0)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(2))
    expect(refreshAvailability).toHaveBeenCalledTimes(1)
    expect(syncRuntime).not.toHaveBeenCalled()
    expect(broadcasts[1]).toMatchObject({
      status: 'failed',
      output: 'installed to ~/.opencode/bin',
    })
    expect(broadcasts[1]?.error).toMatch(/exited with code 0.*"opencode".*not detected on PATH/i)

    // Same guard for update: exit 0 while no longer detected is also a failure.
    await installer.start({ id: 'opencode', action: 'update' })
    await flush()
    calls[1]?.child.close(0)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(4))
    expect(broadcasts[3]?.status).toBe('failed')
    expect(broadcasts[3]?.error).toMatch(/no longer detected on PATH/i)
  })

  it('trusts exit 0 only when availability probing is unavailable (null)', async () => {
    const { installer, calls, broadcasts, syncRuntime } = makeHarness({
      refreshAvailability: async () => null,
    })
    await installer.start({ id: 'qwen', action: 'install' })
    await flush()
    calls[0]?.child.close(0)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(2))
    expect(broadcasts[1]?.status).toBe('succeeded')
    expect(syncRuntime).toHaveBeenCalledTimes(1)
  })

  it('reports non-zero exit, signal termination, and spawn errors with cleaned output', async () => {
    const { installer, calls, broadcasts, refreshAvailability, syncRuntime } = makeHarness()
    await installer.start({ id: 'codex', action: 'install' })
    await flush()
    await flush()
    calls[0]?.child.stderr.write(`${'x'.repeat(3000)}\n\u001b[31mnpm ERR! network\u001b[0m\n`)
    calls[0]?.child.close(1)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(2))
    expect(broadcasts[1]).toMatchObject({ status: 'failed', error: 'Command exited with code 1' })
    expect(broadcasts[1]?.output?.endsWith('npm ERR! network')).toBe(true)
    expect(broadcasts[1]?.output?.length).toBeLessThanOrEqual(2000)
    expect(broadcasts[1]?.output).not.toContain('\u001b')
    expect(refreshAvailability).toHaveBeenCalledTimes(1)
    expect(syncRuntime).not.toHaveBeenCalled()

    await installer.start({ id: 'agy', action: 'install' })
    await flush()
    calls[1]?.child.close(null, 'SIGTERM')
    await vi.waitFor(() => expect(broadcasts).toHaveLength(4))
    expect(broadcasts[3]).toMatchObject({
      status: 'failed',
      error: 'Command terminated by signal SIGTERM',
    })

    // Spawn failures never ran anything, so they skip the login-shell PATH re-discovery.
    await installer.start({ id: 'kimi', action: 'install' })
    await flush()
    calls[2]?.child.emit('error', new Error('spawn ENOENT'))
    calls[2]?.child.close(-2)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(6))
    expect(broadcasts[5]?.status).toBe('failed')
    expect(broadcasts[5]?.error).toContain('spawn ENOENT')
    expect(refreshAvailability).toHaveBeenCalledTimes(2)

    const throwing = makeHarness({
      spawn: () => {
        throw new Error('EACCES')
      },
    })
    await throwing.installer.start({ id: 'qwen', action: 'install' })
    await vi.waitFor(() => expect(throwing.broadcasts).toHaveLength(2))
    expect(throwing.broadcasts[1]?.error).toContain('EACCES')
    expect(throwing.refreshAvailability).not.toHaveBeenCalled()
  })

  it('times out after 5 minutes by default, sends SIGTERM then SIGKILL to the POSIX process group', async () => {
    vi.useFakeTimers()
    expect(CLI_INSTALL_TIMEOUT_MS).toBe(300_000)
    const killPosixGroup = vi.fn()
    const { installer, calls, broadcasts, syncRuntime } = makeHarness({
      timeoutMs: 300_000,
      killGraceMs: 3000,
      killPosixGroup,
    })
    await installer.start({ id: 'claude', action: 'install' })
    await vi.advanceTimersByTimeAsync(0)
    const child = calls[0]?.child
    expect(child?.stdout.destroyed).toBe(false)

    await vi.advanceTimersByTimeAsync(300_000)
    expect(killPosixGroup).toHaveBeenNthCalledWith(1, child?.pid, 'SIGTERM')
    expect(killPosixGroup).toHaveBeenCalledTimes(1)
    expect(broadcasts).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(3000)
    expect(killPosixGroup).toHaveBeenNthCalledWith(2, child?.pid, 'SIGKILL')
    expect(child?.stdout.destroyed).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(broadcasts).toHaveLength(2)
    expect(broadcasts[1]).toMatchObject({ status: 'failed' })
    expect(broadcasts[1]?.error).toMatch(/Timed out after 300s/)
    expect(syncRuntime).not.toHaveBeenCalled()
  })

  it('signals the negative pid (process group) by default on POSIX and ignores unsafe pids', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    killPosixInstallGroup(9876, 'SIGTERM')
    expect(killSpy).toHaveBeenCalledWith(-9876, 'SIGTERM')
    killSpy.mockClear()
    killPosixInstallGroup(1, 'SIGTERM')
    killPosixInstallGroup(0, 'SIGTERM')
    killPosixInstallGroup(process.pid, 'SIGKILL')
    expect(killSpy).not.toHaveBeenCalled()
  })

  it('uses taskkill tree kill on Windows for timeout and dispose', async () => {
    vi.useFakeTimers()
    const killWindowsTree = vi.fn(async () => undefined)
    const killPosixGroup = vi.fn()
    const { installer, calls, broadcasts } = makeHarness({
      platform: 'win32',
      timeoutMs: 1000,
      killGraceMs: 500,
      killWindowsTree,
      killPosixGroup,
    })
    await installer.start({ id: 'claude', action: 'install' })
    await vi.advanceTimersByTimeAsync(0)
    expect(calls[0]?.file).toBe('powershell.exe')
    await vi.advanceTimersByTimeAsync(1500)
    expect(killWindowsTree).toHaveBeenCalledWith(calls[0]?.child.pid)
    expect(killPosixGroup).not.toHaveBeenCalled()
    expect(broadcasts.at(-1)?.status).toBe('failed')

    await installer.start({ id: 'codex', action: 'install' })
    await vi.advanceTimersByTimeAsync(0)
    const disposing = installer.dispose()
    await vi.advanceTimersByTimeAsync(500)
    await disposing
    expect(killWindowsTree).toHaveBeenCalledWith(calls[1]?.child.pid)
    expect(installer.list().map((j) => [j.preset_id, j.status])).toEqual([
      ['claude', 'failed'],
      ['codex', 'failed'],
    ])
  })

  it('dispose() SIGTERMs, waits for grace, SIGKILL-sweeps stubborn groups, and ignores late exits', async () => {
    vi.useFakeTimers()
    const killPosixGroup = vi.fn()
    const { installer, calls, broadcasts, refreshAvailability } = makeHarness({
      killGraceMs: 2000,
      killPosixGroup,
    })
    await installer.start({ id: 'kimi', action: 'install' })
    await vi.advanceTimersByTimeAsync(0)
    const child = calls[0]?.child
    child?.stdout.write('halfway\n')
    await vi.advanceTimersByTimeAsync(0)

    const disposing = installer.dispose()
    expect(killPosixGroup).toHaveBeenNthCalledWith(1, child?.pid, 'SIGTERM')
    expect(installer.list()[0]).toMatchObject({
      preset_id: 'kimi',
      status: 'failed',
      output: 'halfway',
    })
    expect(installer.list()[0]?.error).toMatch(/shutting down/i)
    await expect(installer.start({ id: 'qwen' })).rejects.toThrow(/shutting down/i)

    await vi.advanceTimersByTimeAsync(2000)
    expect(killPosixGroup).toHaveBeenNthCalledWith(2, child?.pid, 'SIGKILL')
    child?.close(0)
    await disposing
    expect(child?.stdout.destroyed).toBe(true)
    // Only the initial running broadcast: no refresh and no final broadcast after shutdown dispose.
    expect(broadcasts).toHaveLength(1)
    expect(refreshAvailability).not.toHaveBeenCalled()
  })

  it('dispose() resolves early once children exit after SIGTERM without sending SIGKILL', async () => {
    vi.useFakeTimers()
    const killPosixGroup = vi.fn()
    const { installer, calls } = makeHarness({ killGraceMs: 5000, killPosixGroup })
    await installer.start({ id: 'qwen', action: 'install' })
    await vi.advanceTimersByTimeAsync(0)
    const disposing = installer.dispose()
    calls[0]?.child.close(0)
    await disposing
    expect(killPosixGroup).toHaveBeenCalledTimes(1)
    expect(killPosixGroup).toHaveBeenCalledWith(calls[0]?.child.pid, 'SIGTERM')
  })

  it('never spawns when dispose() happens during PATH discovery', async () => {
    let releasePath = () => {}
    const pathGate = new Promise<string>((r) => {
      releasePath = () => r('/late/bin')
    })
    const killPosixGroup = vi.fn()
    const { installer, spawn, broadcasts } = makeHarness({
      getUserPath: () => pathGate,
      killPosixGroup,
    })
    await installer.start({ id: 'qwen', action: 'install' })
    await installer.dispose()
    releasePath()
    await flush()
    expect(spawn).not.toHaveBeenCalled()
    expect(killPosixGroup).not.toHaveBeenCalled()
    expect(broadcasts).toHaveLength(1)
    expect(installer.list()[0]?.status).toBe('failed')
  })

  it('waits for an in-flight finalize before starting a new job for the same id', async () => {
    let releaseRefresh = () => {}
    const gate = new Promise<void>((r) => {
      releaseRefresh = r
    })
    const jobs = new Map<string, boolean>([['codex', true]])
    const { installer, calls, setNow } = makeHarness({
      killGraceMs: 10,
      refreshAvailability: async () => {
        await gate
        return [{ id: 'codex', installed: jobs.get('codex') } as unknown as CommandPreset]
      },
    })
    const first = await installer.start({ id: 'codex', action: 'install' })
    await flush()
    calls[0]?.child.close(0)
    await flush()
    setNow(2_000)
    const secondPromise = installer.start({ id: 'codex', action: 'update' })
    releaseRefresh()
    const second = await secondPromise
    expect(second.started_at).not.toBe(first.started_at)
    expect(second.action).toBe('update')
    await flush()
    expect(calls).toHaveLength(2)
    await installer.dispose()
  })

  it('fails when exit 0 cannot be verified because the availability refresh throws', async () => {
    const { installer, calls, broadcasts, syncRuntime } = makeHarness({
      refreshAvailability: async () => {
        throw new Error('login shell failed')
      },
    })
    await installer.start({ id: 'claude', action: 'install' })
    await flush()
    calls[0]?.child.close(0)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(2))
    expect(broadcasts[1]?.status).toBe('failed')
    expect(broadcasts[1]?.error).toMatch(/could not be verified.*login shell failed/i)
    expect(syncRuntime).not.toHaveBeenCalled()
  })

  it('finalizes with the shell exit code when a grandchild keeps stdio open past exit', async () => {
    vi.useFakeTimers()
    const { installer, calls, broadcasts, jobs } = makeHarness({ stdioDrainMs: 3000 })
    jobs.set('gemini', true)
    await installer.start({ id: 'gemini', action: 'install' })
    await vi.advanceTimersByTimeAsync(0)
    const child = calls[0]?.child
    child?.emit('exit', 0, null)
    expect(broadcasts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(child?.stdout.destroyed).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(broadcasts.at(-1)).toMatchObject({ preset_id: 'gemini', status: 'succeeded' })
  })

  it('does not falsely fail when a newer forced refresh supersedes the post-install refresh', async () => {
    const { CliAvailability } = await import('../../src/kernel/cli-availability.ts')
    const bin = makeDir()
    const exe = writeExecutable(bin, 'claude')
    expect(exe).toBeTruthy()
    let releaseSecond = () => {}
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r
    })
    let forcedCalls = 0
    const availability = new CliAvailability({
      getUserPath: async (opts) => {
        if (!opts?.force) return ''
        forcedCalls += 1
        if (forcedCalls === 2) await secondGate
        return forcedCalls === 1 ? '' : bin
      },
      env: () => ({ PATH: '' }),
      platform: process.platform,
    })
    const claude = {
      id: 'claude',
      base_preset_id: null,
      display_name: 'Claude Code',
      command: 'claude',
      args: [],
      env: {},
      is_builtin: true,
      created_at: 0,
      updated_at: 0,
    } satisfies CommandPreset
    await availability.refreshPresets([claude])
    expect(availability.decoratePresets([claude])[0]?.installed).toBe(false)

    // First forced refresh sees the old PATH and is superseded by a second one that sees `bin`.
    const first = availability.refreshPresets([claude], { refresh: true })
    const second = availability.refreshPresets([claude], { refresh: true })
    releaseSecond()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(secondResult.presets[0]?.installed).toBe(true)
    expect(firstResult.presets[0]?.installed).toBe(true)
  })

  it('refuses new installs and skips post-exit refresh/broadcast once the kernel is closing', async () => {
    let closed = false
    const { installer, calls, broadcasts, refreshAvailability } = makeHarness({
      isClosed: () => closed,
    })
    await installer.start({ id: 'codex', action: 'install' })
    await flush()
    closed = true
    calls[0]?.child.close(0)
    await flush()
    expect(refreshAvailability).not.toHaveBeenCalled()
    expect(broadcasts).toHaveLength(1)
    await expect(installer.start({ id: 'gemini' })).rejects.toThrow(/shutting down/i)
  })

  it('rejects start() without spawning when dispose() runs during the default-action probe', async () => {
    let releaseProbe = () => {}
    const probeGate = new Promise<boolean>((r) => {
      releaseProbe = () => r(false)
    })
    const { installer, spawn, broadcasts } = makeHarness({ isPresetInstalled: () => probeGate })
    const starting = installer.start({ id: 'claude' })
    const rejection = expect(starting).rejects.toThrow(/shutting down/i)
    await installer.dispose()
    releaseProbe()
    await rejection
    await flush()
    expect(spawn).not.toHaveBeenCalled()
    expect(broadcasts).toEqual([])
    expect(installer.list()).toEqual([])
  })

  it('rejects start() without spawning when dispose() runs while awaiting an in-flight finalize', async () => {
    let releaseRefresh = () => {}
    const refreshGate = new Promise<void>((r) => {
      releaseRefresh = r
    })
    const { installer, calls, spawn, broadcasts } = makeHarness({
      refreshAvailability: async () => {
        await refreshGate
        return []
      },
    })
    await installer.start({ id: 'claude', action: 'install' })
    await flush()
    expect(spawn).toHaveBeenCalledTimes(1)
    calls[0]?.child.close(0)
    await flush()
    const restarting = installer.start({ id: 'claude', action: 'update' })
    const rejection = expect(restarting).rejects.toThrow(/shutting down/i)
    await installer.dispose()
    releaseRefresh()
    await rejection
    await flush()
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(broadcasts.map((b) => b.status)).toEqual(['running'])
  })

  it('aborts before spawn and records shutdown when closing begins during PATH discovery', async () => {
    let closed = false
    let releasePath = () => {}
    const pathGate = new Promise<string>((r) => {
      releasePath = () => r('/late/bin')
    })
    const { installer, spawn, broadcasts } = makeHarness({
      isClosed: () => closed,
      getUserPath: () => pathGate,
    })
    await installer.start({ id: 'qwen', action: 'install' })
    closed = true
    releasePath()
    await flush()
    expect(spawn).not.toHaveBeenCalled()
    expect(broadcasts.map((b) => b.status)).toEqual(['running'])
    expect(installer.list()[0]?.status).toBe('failed')
    expect(installer.list()[0]?.error).toMatch(/shutting down/i)
  })

  it('clears the install timeout on exit so a slow stdio drain past the deadline still succeeds', async () => {
    vi.useFakeTimers()
    const killPosixGroup = vi.fn()
    const { installer, calls, broadcasts, jobs } = makeHarness({
      timeoutMs: 300_000,
      stdioDrainMs: 5_000,
      killPosixGroup,
    })
    jobs.set('codex', true)
    await installer.start({ id: 'codex', action: 'install' })
    await vi.advanceTimersByTimeAsync(299_000)
    const child = calls[0]?.child
    child?.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(killPosixGroup).not.toHaveBeenCalled()
    expect(broadcasts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(child?.stdout.destroyed).toBe(true)
    expect(broadcasts.at(-1)).toMatchObject({ preset_id: 'codex', status: 'succeeded' })
    expect(killPosixGroup).not.toHaveBeenCalled()
  })

  it('follows three overlapping forced refreshes to the newest preset status', async () => {
    const { CliAvailability } = await import('../../src/kernel/cli-availability.ts')
    const bin = makeDir()
    writeExecutable(bin, 'claude')
    const gates: Array<() => void> = []
    const paths = ['', '', bin]
    let forcedCalls = 0
    const availability = new CliAvailability({
      getUserPath: (opts) => {
        if (!opts?.force) return Promise.resolve('')
        const index = forcedCalls++
        return new Promise<string>((resolve) => {
          gates.push(() => resolve(paths[index] ?? ''))
        })
      },
      env: () => ({ PATH: '' }),
      platform: process.platform,
    })
    const claude = {
      id: 'claude',
      base_preset_id: null,
      display_name: 'Claude Code',
      command: 'claude',
      args: [],
      env: {},
      is_builtin: true,
      created_at: 0,
      updated_at: 0,
    } satisfies CommandPreset
    await availability.refreshPresets([claude])
    expect(availability.decoratePresets([claude])[0]?.installed).toBe(false)

    const first = availability.refreshPresets([claude], { refresh: true })
    const second = availability.refreshPresets([claude], { refresh: true })
    gates[0]?.()
    await flush()
    const third = availability.refreshPresets([claude], { refresh: true })
    gates[1]?.()
    await flush()
    gates[2]?.()
    const [r1, r2, r3] = await Promise.all([first, second, third])
    expect(r3.presets[0]?.installed).toBe(true)
    expect(r2.presets[0]?.installed).toBe(true)
    expect(r1.presets[0]?.installed).toBe(true)
  })

  it('uses the shutdown error and skips Skill sync when closing begins during post-install refresh', async () => {
    let closed = false
    let releaseRefresh = () => {}
    const refreshGate = new Promise<void>((r) => {
      releaseRefresh = r
    })
    const { installer, calls, broadcasts, syncRuntime } = makeHarness({
      isClosed: () => closed,
      // Mirrors `readOpenPresets` returning [] once the service is closing.
      refreshAvailability: async () => {
        await refreshGate
        return []
      },
    })
    await installer.start({ id: 'claude', action: 'install' })
    await flush()
    calls[0]?.child.close(0)
    await flush()
    closed = true
    releaseRefresh()
    await flush()
    await flush()
    expect(syncRuntime).not.toHaveBeenCalled()
    expect(broadcasts.map((b) => b.status)).toEqual(['running'])
    expect(installer.list()[0]?.status).toBe('failed')
    expect(installer.list()[0]?.error).toMatch(/shutting down/i)
    expect(installer.list()[0]?.error).not.toMatch(/not detected on PATH/i)
  })

  it('keeps started_at strictly increasing across same-millisecond retries of one preset', async () => {
    const { installer, calls, broadcasts } = makeHarness({ killGraceMs: 10 })
    const first = await installer.start({ id: 'codex', action: 'install' })
    await flush()
    calls[0]?.child.close(1)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(2))
    const second = await installer.start({ id: 'codex', action: 'install' })
    await flush()
    calls[1]?.child.close(1)
    await vi.waitFor(() => expect(broadcasts).toHaveLength(4))
    const third = await installer.start({ id: 'codex', action: 'install' })
    const other = await installer.start({ id: 'qwen', action: 'install' })
    expect([first.started_at, second.started_at, third.started_at]).toEqual([1_000, 1_001, 1_002])
    expect(other.started_at).toBe(1_000)
    await installer.dispose()
  })
})
