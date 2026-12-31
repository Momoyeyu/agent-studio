import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import type { ResolvedLaunch } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'
import { findExecutableOnWindows } from './presets.ts'

const PROBE_TIMEOUT_MS = 2000
const PROBE_MAX_BUFFER_BYTES = 1024 * 1024
const MAX_CACHE_ENTRIES = 64
const DEFAULT_MAX_ATTEMPTS = 2
const DEFAULT_RETRY_DELAY_MS = 250
const DEFAULT_TRANSIENT_COOLDOWN_MS = 30_000
const NO_DAEMON_HELP_RE = /(?<![\w-])--no-daemon(?![\w-])/
const DAEMON_FLAG_RE = /^--(?:no-daemon|managed-daemon|daemon)(?:=|$)/
const TIMEOUT_ERROR_CODES = new Set(['ETIMEDOUT', 'ERR_CHILD_PROCESS_IO_TIMEOUT'])
const TRANSIENT_ERRNO_CODES = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'EBUSY', 'ETXTBSY'])

export const hasCodexDaemonArgs = (args: readonly string[]): boolean => {
  for (const arg of args) {
    if (arg === '--') break
    if (DAEMON_FLAG_RE.test(arg)) return true
  }
  return false
}

export interface CodexNoDaemonOptions {
  startupCommand?: string | null
  supportsNoDaemon: boolean
}

export const withCodexNoDaemon = (
  launch: Pick<ResolvedLaunch, 'brand' | 'args'>,
  options: CodexNoDaemonOptions
): string[] => {
  if (launch.brand !== 'codex') return launch.args
  if (options.startupCommand?.trim()) return launch.args
  if (!options.supportsNoDaemon) return launch.args
  if (hasCodexDaemonArgs(launch.args)) return launch.args
  return ['--no-daemon', ...launch.args]
}

export type ExecFileProbe = (
  file: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv
    timeout: number
    killSignal?: NodeJS.Signals
    windowsHide: boolean
    maxBuffer: number
    windowsVerbatimArguments?: boolean
  },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => void

export type CodexProbeFailureKind = 'timeout' | 'transient' | 'deterministic'

export const classifyProbeError = (
  error: unknown
): { kind: CodexProbeFailureKind; code: string | null } => {
  const record = (error ?? {}) as { killed?: unknown; code?: unknown }
  let code: string | null = null
  if (typeof record.code === 'string') code = record.code
  else if (typeof record.code === 'number') code = String(record.code)
  if (record.killed === true || (code !== null && TIMEOUT_ERROR_CODES.has(code))) {
    return { kind: 'timeout', code: code ?? 'TIMEOUT' }
  }
  if (code !== null && TRANSIENT_ERRNO_CODES.has(code)) return { kind: 'transient', code }
  return { kind: 'deterministic', code }
}

export interface CodexNoDaemonProbeDeps {
  execFile?: ExecFileProbe
  resolveBinary?: (
    command: string,
    env: NodeJS.ProcessEnv,
    cwd?: string
  ) => { execPath: string; mtimeMs: number; ctimeMs?: number } | null
  timeoutMs?: number
  platform?: NodeJS.Platform
  maxAttempts?: number
  retryDelayMs?: number
  transientCooldownMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  log?: (message: string, meta: Record<string, unknown>) => void
}

const readEnvKey = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}

const isPosixExecutableFile = (candidate: string): boolean => {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const resolveExecutable = (
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cwd?: string
): { execPath: string; mtimeMs: number; ctimeMs?: number } | null => {
  const trimmed = command.trim()
  if (!trimmed) return null
  try {
    let found: string | null = null
    if (platform === 'win32') {
      found = findExecutableOnWindows(trimmed, env)
    } else if (trimmed.includes('/')) {
      const candidate = isAbsolute(trimmed) ? trimmed : resolve(cwd ?? process.cwd(), trimmed)
      if (isPosixExecutableFile(candidate)) found = candidate
    } else {
      for (const rawDir of (readEnvKey(env, 'PATH') ?? '').split(delimiter)) {
        const dir = rawDir.trim()
        if (!dir) continue
        const candidate = join(dir, trimmed)
        if (isPosixExecutableFile(candidate)) {
          found = candidate
          break
        }
      }
    }
    if (!found) return null
    const execPath = realpathSync(found)
    const stat = statSync(execPath)
    if (!stat.isFile()) return null
    return { execPath, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }
  } catch {
    return null
  }
}

interface ProbeAttemptOutcome {
  supported: boolean
  failureKind: CodexProbeFailureKind | null
  code: string | null
}

interface TransientFailureEntry {
  stamp: string
  failedAt: number
  kind: Exclude<CodexProbeFailureKind, 'deterministic'>
  code: string | null
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
  })

const stampOf = (binary: { mtimeMs: number; ctimeMs?: number }): string =>
  binary.ctimeMs !== undefined ? `${binary.mtimeMs}:${binary.ctimeMs}` : String(binary.mtimeMs)

const capMap = <K, V>(map: Map<K, V>, limit: number): void => {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) return
    map.delete(oldest)
  }
}

// Caches ONLY conclusive outcomes (clean --help parse, or deterministic errors) by resolved binary
// + stamp, dedupes concurrent callers onto one in-flight probe, and bounds recovery from transient
// stalls (first-exec security scan / load): retries once inline (hard per-attempt timeout + SIGKILL),
// then applies a pure-timestamp cooldown (no timers) so repeated spawns stay fast while self-healing
// without requiring a binary update.
export class CodexNoDaemonProbe {
  private readonly execFile: ExecFileProbe
  private readonly resolveBinary: NonNullable<CodexNoDaemonProbeDeps['resolveBinary']>
  private readonly timeoutMs: number
  private readonly platform: NodeJS.Platform
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private readonly transientCooldownMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly log: (message: string, meta: Record<string, unknown>) => void
  private readonly cache = new Map<string, { stamp: string; supported: boolean }>()
  private readonly inFlight = new Map<string, { stamp: string; result: Promise<boolean> }>()
  private readonly transientFailures = new Map<string, TransientFailureEntry>()

  constructor(deps: CodexNoDaemonProbeDeps = {}) {
    this.execFile =
      deps.execFile ??
      ((file, args, options, callback) => {
        execFile(file, args, options, (error, stdout, stderr) => {
          callback(error, String(stdout ?? ''), String(stderr ?? ''))
        })
      })
    this.platform = deps.platform ?? process.platform
    this.timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS
    this.maxAttempts = Math.max(1, Math.floor(deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS))
    this.retryDelayMs = Math.max(0, deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS)
    this.transientCooldownMs = Math.max(
      0,
      deps.transientCooldownMs ?? DEFAULT_TRANSIENT_COOLDOWN_MS
    )
    this.sleep = deps.sleep ?? defaultSleep
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? ((message, meta) => console.warn(message, meta))
    this.resolveBinary =
      deps.resolveBinary ??
      ((command, env, cwd) => resolveExecutable(command, env, this.platform, cwd))
  }

  supportsNoDaemon(command: string, env: NodeJS.ProcessEnv, cwd?: string): Promise<boolean> {
    const binary = this.resolveBinary(command, env, cwd)
    if (!binary) return Promise.resolve(false)
    const cacheKey = this.platform === 'win32' ? binary.execPath.toLowerCase() : binary.execPath
    const stamp = stampOf(binary)
    const cached = this.cache.get(cacheKey)
    if (cached && cached.stamp === stamp) return Promise.resolve(cached.supported)
    const running = this.inFlight.get(cacheKey)
    if (running && running.stamp === stamp) return running.result
    const failed = this.transientFailures.get(cacheKey)
    if (failed && failed.stamp === stamp && this.now() - failed.failedAt < this.transientCooldownMs)
      return Promise.resolve(false)

    const entry = {
      stamp,
      result: this.probeWithRetry(cacheKey, stamp, binary.execPath, auxiliaryProcessEnv(env)),
    }
    this.inFlight.set(cacheKey, entry)
    entry.result
      .finally(() => {
        if (this.inFlight.get(cacheKey) === entry) this.inFlight.delete(cacheKey)
      })
      .catch(() => undefined)
    return entry.result
  }

  async resolveLaunchArgs(
    launch: Pick<ResolvedLaunch, 'brand' | 'command' | 'args'>,
    options: { startupCommand?: string | null; env: NodeJS.ProcessEnv; cwd?: string }
  ): Promise<string[]> {
    if (launch.brand !== 'codex') return launch.args
    if (options.startupCommand?.trim()) return launch.args
    if (hasCodexDaemonArgs(launch.args)) return launch.args
    const supportsNoDaemon = await this.supportsNoDaemon(launch.command, options.env, options.cwd)
    return withCodexNoDaemon(launch, {
      startupCommand: options.startupCommand,
      supportsNoDaemon,
    })
  }

  private async probeWithRetry(
    cacheKey: string,
    stamp: string,
    execPath: string,
    env: NodeJS.ProcessEnv
  ): Promise<boolean> {
    let outcome = await this.runHelpProbe(execPath, env)
    for (let attempt = 1; attempt < this.maxAttempts; attempt += 1) {
      if (outcome.failureKind === null || outcome.failureKind === 'deterministic') break
      await this.sleep(this.retryDelayMs)
      outcome = await this.runHelpProbe(execPath, env)
    }
    if (outcome.failureKind === null || outcome.failureKind === 'deterministic') {
      this.cache.set(cacheKey, { stamp, supported: outcome.supported })
      capMap(this.cache, MAX_CACHE_ENTRIES)
      this.transientFailures.delete(cacheKey)
      return outcome.supported
    }
    this.recordTransientFailure(cacheKey, stamp, outcome.failureKind, outcome.code)
    return false
  }

  // Once-per-episode metadata-only warn (no binary paths/env/CLI output): a failure with the same
  // (stamp, kind, code) refreshes cooldown silently; a conclusive probe drops the entry on recovery.
  private recordTransientFailure(
    cacheKey: string,
    stamp: string,
    kind: TransientFailureEntry['kind'],
    code: string | null
  ): void {
    const prev = this.transientFailures.get(cacheKey)
    const continuing =
      prev !== undefined && prev.stamp === stamp && prev.kind === kind && prev.code === code
    this.transientFailures.set(cacheKey, { stamp, failedAt: this.now(), kind, code })
    capMap(this.transientFailures, MAX_CACHE_ENTRIES)
    if (continuing) return
    this.log('[codex-probe] --no-daemon probe failed transiently; negative not cached', {
      kind,
      code,
      attempts: this.maxAttempts,
      cooldown_ms: this.transientCooldownMs,
    })
  }

  private runHelpProbe(execPath: string, env: NodeJS.ProcessEnv): Promise<ProbeAttemptOutcome> {
    return new Promise<ProbeAttemptOutcome>((resolveProbe) => {
      const done = (error: Error | null, stdout: string, stderr: string) => {
        if (error) {
          const { kind, code } = classifyProbeError(error)
          resolveProbe({ supported: false, failureKind: kind, code })
          return
        }
        const supported = NO_DAEMON_HELP_RE.test(stripAnsi(`${stdout}\n${stderr}`))
        resolveProbe({ supported, failureKind: null, code: null })
      }
      const probeOptions = {
        env,
        timeout: this.timeoutMs,
        killSignal: 'SIGKILL' as const,
        windowsHide: true,
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
      }
      try {
        const ext = extname(execPath).toLowerCase()
        if (this.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
          const comspec = env.ComSpec || 'cmd.exe'
          const commandLine = `""${execPath.replaceAll('"', '')}" --help"`
          this.execFile(
            comspec,
            ['/d', '/s', '/c', commandLine],
            { ...probeOptions, windowsVerbatimArguments: true },
            done
          )
        } else {
          this.execFile(execPath, ['--help'], probeOptions, done)
        }
      } catch (error) {
        const { kind, code } = classifyProbeError(error)
        resolveProbe({ supported: false, failureKind: kind, code })
      }
    })
  }
}
