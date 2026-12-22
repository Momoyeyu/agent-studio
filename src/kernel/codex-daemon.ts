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
// `-` is not a `\w` character, so `\b--no-daemon\b` misses whitespace-delimited flags.
const NO_DAEMON_HELP_RE = /(?<![\w-])--no-daemon(?![\w-])/
const DAEMON_FLAG_RE = /^--(?:no-daemon|managed-daemon|daemon)(?:=|$)/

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
    windowsHide: boolean
    maxBuffer: number
    windowsVerbatimArguments?: boolean
  },
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => void

export interface CodexNoDaemonProbeDeps {
  execFile?: ExecFileProbe
  resolveBinary?: (
    command: string,
    env: NodeJS.ProcessEnv,
    cwd?: string
  ) => { execPath: string; mtimeMs: number; ctimeMs?: number } | null
  timeoutMs?: number
  platform?: NodeJS.Platform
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

export class CodexNoDaemonProbe {
  private readonly execFile: ExecFileProbe
  private readonly resolveBinary: NonNullable<CodexNoDaemonProbeDeps['resolveBinary']>
  private readonly timeoutMs: number
  private readonly platform: NodeJS.Platform
  private readonly cache = new Map<string, { stamp: string; result: Promise<boolean> }>()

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
    this.resolveBinary =
      deps.resolveBinary ??
      ((command, env, cwd) => resolveExecutable(command, env, this.platform, cwd))
  }

  supportsNoDaemon(command: string, env: NodeJS.ProcessEnv, cwd?: string): Promise<boolean> {
    const binary = this.resolveBinary(command, env, cwd)
    if (!binary) return Promise.resolve(false)
    const cacheKey = this.platform === 'win32' ? binary.execPath.toLowerCase() : binary.execPath
    const stamp =
      binary.ctimeMs !== undefined ? `${binary.mtimeMs}:${binary.ctimeMs}` : String(binary.mtimeMs)
    const cached = this.cache.get(cacheKey)
    if (cached && cached.stamp === stamp) return cached.result

    // Probe the configured launch binary, never with the agent PTY's Studio control variables.
    const result = this.runHelpProbe(binary.execPath, auxiliaryProcessEnv(env))
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(cacheKey, { stamp, result })
    return result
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

  private runHelpProbe(execPath: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    return new Promise<boolean>((resolveProbe) => {
      const done = (error: Error | null, stdout: string, stderr: string) => {
        if (error) {
          resolveProbe(false)
          return
        }
        resolveProbe(NO_DAEMON_HELP_RE.test(stripAnsi(`${stdout}\n${stderr}`)))
      }
      const probeOptions = {
        env,
        timeout: this.timeoutMs,
        windowsHide: true,
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
      }
      try {
        const ext = extname(execPath).toLowerCase()
        if (this.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
          const comspec = env.ComSpec || 'cmd.exe'
          // libuv CRT-escapes inner quotes in string[] args, leaving literal \" under `cmd /s /c`.
          // Verbatim args with an outer quote pair let cmd /s strip only the outer quotes, keeping
          // the executable path quoted even when it contains spaces or shell metacharacters.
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
      } catch {
        resolveProbe(false)
      }
    })
  }
}
