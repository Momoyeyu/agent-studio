import { execFile } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CodexNoDaemonProbe,
  type ExecFileProbe,
  hasCodexDaemonArgs,
  withCodexNoDaemon,
} from '../../src/kernel/codex-daemon.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'

const CODEX_0177_HELP = `Usage: codex [OPTIONS] [PROMPT]
       codex [OPTIONS] <COMMAND> [ARGS]

Options:
  -m, --model <MODEL>
      --no-daemon
          Run without the shared background server, even if it is already running
`

const LEGACY_CODEX_HELP = `Usage: codex [OPTIONS] [PROMPT]

Options:
  -m, --model <MODEL>
  -c, --config <key=value>
`

// Real-subprocess specs give fresh temp scripts room for first-exec scanning/contention (prod
// defaults stay covered by the stubbed error/timeout specs above) and await a warm-up exec first.
const REAL_PROBE_TIMEOUT_MS = 10_000
const warmUpExecutable = (file: string): Promise<void> =>
  new Promise((resolve) => {
    execFile(file, ['--help'], { timeout: REAL_PROBE_TIMEOUT_MS, windowsHide: true }, () =>
      resolve()
    )
  })

describe('withCodexNoDaemon', () => {
  it('injects --no-daemon before subcommands and preserves option/value pairs', () => {
    expect(withCodexNoDaemon({ brand: 'codex', args: [] }, { supportsNoDaemon: true })).toEqual([
      '--no-daemon',
    ])
    expect(
      withCodexNoDaemon(
        { brand: 'codex', args: ['resume', '019c0000-0000-7000-8000-000000000001'] },
        { supportsNoDaemon: true }
      )
    ).toEqual(['--no-daemon', 'resume', '019c0000-0000-7000-8000-000000000001'])
    expect(
      withCodexNoDaemon(
        { brand: 'codex', args: ['--profile', 'resume', '-c', 'model=o3'] },
        { supportsNoDaemon: true }
      )
    ).toEqual(['--no-daemon', '--profile', 'resume', '-c', 'model=o3'])
  })

  it('assembles buildNodeLaunch resume arguments in clap global-flag order without mutating launch', () => {
    const db = new StudioDb(':memory:')
    try {
      const sessionId = '019c0000-0000-7000-8000-0000000000aa'
      const launch = buildNodeLaunch(db, {
        preset_id: 'codex',
        mode: 'auto',
        model: 'gpt-5.3-codex',
        session_id: sessionId,
      })
      expect(launch.args).toEqual([
        '--ask-for-approval',
        'never',
        '--sandbox',
        'workspace-write',
        '--model',
        'gpt-5.3-codex',
        'resume',
        sessionId,
      ])
      const injected = withCodexNoDaemon(launch, {
        startupCommand: null,
        supportsNoDaemon: true,
      })
      expect(injected).toEqual(['--no-daemon', ...launch.args])
      expect(launch.args).not.toContain('--no-daemon')
    } finally {
      db.close()
    }
  })

  it('does not inject when unsupported, non-codex, or using a custom startup_command', () => {
    expect(
      withCodexNoDaemon({ brand: 'codex', args: ['resume', 'abc'] }, { supportsNoDaemon: false })
    ).toEqual(['resume', 'abc'])
    expect(
      withCodexNoDaemon({ brand: 'claude', args: ['--resume', 'abc'] }, { supportsNoDaemon: true })
    ).toEqual(['--resume', 'abc'])
    expect(
      withCodexNoDaemon(
        { brand: 'codex', args: [] },
        { startupCommand: 'codex --managed-daemon', supportsNoDaemon: true }
      )
    ).toEqual([])
  })

  it('respects explicit daemon flags already present in preset arguments', () => {
    for (const flag of [
      '--no-daemon',
      '--managed-daemon',
      '--daemon',
      '--no-daemon=true',
      '--managed-daemon=false',
    ]) {
      const args = ['-c', 'model=o3', flag, 'resume', 'abc']
      expect(hasCodexDaemonArgs(args)).toBe(true)
      expect(withCodexNoDaemon({ brand: 'codex', args }, { supportsNoDaemon: true })).toBe(args)
    }
    expect(hasCodexDaemonArgs(['--profile=--no-daemon'])).toBe(false)
    expect(hasCodexDaemonArgs(['--model', 'o3', 'resume', 'abc'])).toBe(false)
  })
})

describe('CodexNoDaemonProbe', () => {
  const tempDirs: string[] = []
  const makeTempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-no-daemon-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('caches --help probes by resolved executable path and mtime, re-probing on binary update', async () => {
    const calls: Array<{ file: string; args: string[]; timeout: number }> = []
    let helpOutput = LEGACY_CODEX_HELP
    const execFile: ExecFileProbe = (file, args, options, callback) => {
      calls.push({ file, args, timeout: options.timeout })
      callback(null, helpOutput, '')
    }
    let binary = { execPath: '/opt/tools/bin/codex', mtimeMs: 1000, ctimeMs: 1000 }
    const probe = new CodexNoDaemonProbe({
      execFile,
      resolveBinary: () => binary,
      platform: 'linux',
    })
    const env = { PATH: '/opt/tools/bin' }

    expect(await probe.supportsNoDaemon('codex', env)).toBe(false)
    expect(await probe.supportsNoDaemon('codex', env)).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      file: '/opt/tools/bin/codex',
      args: ['--help'],
      timeout: 2000,
    })

    helpOutput = CODEX_0177_HELP
    binary = { execPath: '/opt/tools/bin/codex', mtimeMs: 2000, ctimeMs: 2000 }
    expect(await probe.supportsNoDaemon('codex', env)).toBe(true)
    expect(await probe.supportsNoDaemon('codex', env)).toBe(true)
    expect(calls).toHaveLength(2)

    binary = { execPath: '/usr/local/bin/codex', mtimeMs: 2000, ctimeMs: 2000 }
    expect(await probe.supportsNoDaemon('codex', env)).toBe(true)
    expect(calls).toHaveLength(3)
  })

  it('invalidates the cache when ctime changes even if tarball mtimes are preserved', async () => {
    let calls = 0
    let binary = { execPath: '/opt/homebrew/bin/codex', mtimeMs: 1700000000000, ctimeMs: 10 }
    const probe = new CodexNoDaemonProbe({
      execFile: (_file, _args, _options, callback) => {
        calls += 1
        callback(null, LEGACY_CODEX_HELP, '')
      },
      resolveBinary: () => binary,
      platform: 'darwin',
    })

    expect(await probe.supportsNoDaemon('codex', {})).toBe(false)
    binary = { execPath: '/opt/homebrew/bin/codex', mtimeMs: 1700000000000, ctimeMs: 20 }
    expect(await probe.supportsNoDaemon('codex', {})).toBe(false)
    expect(calls).toBe(2)
  })

  it('treats exhausted timeouts (bounded retry, short cooldown — never permanently cached), errors, and sync failures as unsupported without blocking', async () => {
    let calls = 0
    let now = 1_000
    let healthy = false
    const probe = new CodexNoDaemonProbe({
      execFile: (_file, _args, _options, callback) => {
        calls += 1
        if (healthy) {
          callback(null, CODEX_0177_HELP, '')
          return
        }
        const err = Object.assign(new Error('Command timed out'), {
          killed: true,
          code: 'ETIMEDOUT',
        })
        callback(err, CODEX_0177_HELP, '')
      },
      resolveBinary: () => ({ execPath: '/slow/codex', mtimeMs: 100 }),
      platform: 'linux',
      sleep: async () => undefined,
      now: () => now,
    })

    expect(await probe.supportsNoDaemon('codex', {})).toBe(false)
    expect(calls).toBe(2) // 1 initial attempt + 1 bounded retry (never unbounded)
    expect(await probe.supportsNoDaemon('codex', {})).toBe(false)
    expect(calls).toBe(2) // short cooldown: no repeated spawn storm
    healthy = true
    now += 30_000
    expect(await probe.supportsNoDaemon('codex', {})).toBe(true) // self-heals without binary update
    expect(calls).toBe(3)

    const throwingProbe = new CodexNoDaemonProbe({
      execFile: () => {
        throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' })
      },
      resolveBinary: () => ({ execPath: '/broken/codex', mtimeMs: 100 }),
      platform: 'linux',
    })
    expect(await throwingProbe.supportsNoDaemon('codex', {})).toBe(false)

    const missingProbe = new CodexNoDaemonProbe({
      resolveBinary: () => null,
      execFile: () => {
        throw new Error('should not be called')
      },
    })
    expect(await missingProbe.supportsNoDaemon('definitely-missing-codex-binary', {})).toBe(false)
  })

  it('matches --no-daemon on stderr help output and skips probing when launch is ineligible', async () => {
    let calls = 0
    const probe = new CodexNoDaemonProbe({
      execFile: (_file, _args, _options, callback) => {
        calls += 1
        callback(null, '', CODEX_0177_HELP)
      },
      resolveBinary: () => ({ execPath: '/bin/codex', mtimeMs: 100 }),
      platform: 'linux',
    })
    const env = { PATH: '/bin' }

    expect(
      await probe.resolveLaunchArgs({ brand: 'claude', command: 'claude', args: [] }, { env })
    ).toEqual([])
    expect(
      await probe.resolveLaunchArgs(
        { brand: 'codex', command: 'codex', args: [] },
        { startupCommand: 'codex', env }
      )
    ).toEqual([])
    expect(
      await probe.resolveLaunchArgs(
        { brand: 'codex', command: 'codex', args: ['--managed-daemon'] },
        { env }
      )
    ).toEqual(['--managed-daemon'])
    expect(calls).toBe(0)

    expect(
      await probe.resolveLaunchArgs(
        { brand: 'codex', command: 'codex', args: ['resume', 'sess-1'] },
        { env }
      )
    ).toEqual(['--no-daemon', 'resume', 'sess-1'])
    expect(calls).toBe(1)
  })

  it('invokes .cmd shims through cmd.exe with verbatim outer quotes on Windows', async () => {
    const calls: Array<{
      file: string
      args: string[]
      verbatim: boolean | undefined
    }> = []
    const probe = new CodexNoDaemonProbe({
      execFile: (file, args, options, callback) => {
        calls.push({ file, args, verbatim: options.windowsVerbatimArguments })
        callback(null, CODEX_0177_HELP, '')
      },
      resolveBinary: () => ({
        execPath: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd',
        mtimeMs: 1,
      }),
      platform: 'win32',
    })

    expect(
      await probe.supportsNoDaemon('codex', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })
    ).toBe(true)
    expect(calls).toEqual([
      {
        file: 'C:\\Windows\\System32\\cmd.exe',
        args: ['/d', '/s', '/c', '""C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd" --help"'],
        verbatim: true,
      },
    ])
  })

  it.runIf(process.platform === 'win32')(
    'executes real .cmd shims on Windows across plain, spaced, and metacharacter paths',
    async () => {
      const root = makeTempDir()
      for (const sub of ['plain', 'with spaces', 'with (x64) & spaces']) {
        const dir = join(root, sub)
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'codex.cmd'),
          '@echo off\r\necho Usage: codex [OPTIONS]\r\necho   --no-daemon  Run without daemon\r\n'
        )
        const probe = new CodexNoDaemonProbe({ timeoutMs: REAL_PROBE_TIMEOUT_MS })
        const env = {
          PATH: dir,
          ComSpec: process.env.ComSpec || 'cmd.exe',
          SystemRoot: process.env.SystemRoot,
          PATHEXT: process.env.PATHEXT,
        }
        expect(await probe.supportsNoDaemon('codex', env, root)).toBe(true)
        expect(
          await probe.resolveLaunchArgs({ brand: 'codex', command: 'codex', args: [] }, { env })
        ).toEqual(['--no-daemon'])
      }
    },
    45_000
  )

  it.runIf(process.platform !== 'win32')(
    'resolves bare commands through PATH, follows symlinks, and executes real --help scripts',
    async () => {
      const root = makeTempDir()
      const binDir = join(root, 'bin')
      const pkgDir = join(root, 'pkg')
      mkdirSync(binDir, { recursive: true })
      mkdirSync(pkgDir, { recursive: true })

      const realBin = join(pkgDir, 'codex-real')
      const writeCli = async (helpText: string) => {
        writeFileSync(realBin, `#!/bin/sh\nprintf '%s\\n' '${helpText}'\n`)
        chmodSync(realBin, 0o755)
        await warmUpExecutable(realBin)
      }
      await writeCli(LEGACY_CODEX_HELP)
      symlinkSync(realBin, join(binDir, 'codex'))

      const probe = new CodexNoDaemonProbe({
        platform: 'darwin',
        timeoutMs: REAL_PROBE_TIMEOUT_MS,
      })
      const env = { PATH: binDir }

      expect(await probe.supportsNoDaemon('codex', env)).toBe(false)

      writeFileSync(realBin, `#!/bin/sh\nprintf '%s\\n' '${CODEX_0177_HELP}'\n`)
      chmodSync(realBin, 0o755)
      utimesSync(realBin, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
      await warmUpExecutable(realBin)
      expect(await probe.supportsNoDaemon('codex', env)).toBe(true)

      expect(
        await probe.resolveLaunchArgs(
          { brand: 'codex', command: 'codex', args: ['resume', 'sess-2'] },
          { env }
        )
      ).toEqual(['--no-daemon', 'resume', 'sess-2'])
    },
    45_000
  )
})
