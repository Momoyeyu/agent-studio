import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type { CliInstallJob, CliInstallRecipe } from '../shared/cli-installation.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { CommandPreset } from '../shared/types.ts'
import { renderCarriageReturns, trimRingBuffer } from './ansi.ts'
import { buildCliProbeEnv } from './cli-probe.ts'
import { isValidSpawnedPid } from './pty-process-group.ts'

export const MAX_INSTALL_CAPTURE_CHARS = 16 * 1024
export const INSTALL_SHUTDOWN_ERROR = 'Install cancelled: Agent Studio is shutting down'
const MAX_OUTPUT_LINES = 25
const MAX_OUTPUT_CHARS = 2000

const PROXY_ENV_NAMES = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'])
const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  CI: '1',
  NONINTERACTIVE: '1',
  npm_config_yes: 'true',
  TERM: 'dumb',
}

export type CliInstallSpawn = (
  file: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

export const defaultCliInstallSpawn: CliInstallSpawn = (file, args, options) =>
  spawn(file, [...args], options) as ChildProcess

const findEnvKey = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase())

const setEnvValue = (env: NodeJS.ProcessEnv, key: string, value: string): void => {
  const existing = findEnvKey(env, key)
  if (existing && existing !== key) delete env[existing]
  env[key] = value
}

// Installer environment: probe PATH (login + common bin dirs, no `studio` shim) minus host agent
// markers, plus non-interactive flags. Proxy variables (including loopback proxies that
// `sanitizeInheritedEnv` strips for PTYs) and HOME/USERPROFILE are preserved for downloads.
export const buildCliInstallEnv = (input: {
  userPath: string
  baseEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): NodeJS.ProcessEnv => {
  const source = input.baseEnv ?? process.env
  const env = buildCliProbeEnv({
    userPath: input.userPath,
    baseEnv: source,
    platform: input.platform,
  })
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (
      upper.startsWith('AGENT_STUDIO_') ||
      upper.startsWith('CLAUDE_CODE_') ||
      upper === 'NO_COLOR'
    ) {
      delete env[key]
    }
  }
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && PROXY_ENV_NAMES.has(key.toLowerCase())) env[key] = value
  }
  for (const [key, value] of Object.entries(NON_INTERACTIVE_ENV)) setEnvValue(env, key, value)
  return env
}

export interface CliInstallSpawnSpec {
  file: string
  args: string[]
  options: SpawnOptions
}

export const buildCliInstallSpawn = (input: {
  recipe: CliInstallRecipe
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  bashExists?: () => boolean
}): CliInstallSpawnSpec => {
  const stdio: SpawnOptions['stdio'] = ['ignore', 'pipe', 'pipe']
  if (input.platform === 'win32') {
    const options: SpawnOptions = { env: input.env, stdio, windowsHide: true }
    if (input.recipe.runner === 'powershell') {
      return {
        file: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          input.recipe.command,
        ],
        options,
      }
    }
    const comSpecKey = findEnvKey(input.env, 'COMSPEC')
    const file = (comSpecKey ? input.env[comSpecKey]?.trim() : '') || 'cmd.exe'
    return { file, args: ['/d', '/s', '/c', input.recipe.command], options }
  }
  const hasBash = input.bashExists ? input.bashExists() : existsSync('/bin/bash')
  return {
    file: hasBash ? '/bin/bash' : '/bin/sh',
    args: ['-c', input.recipe.command],
    options: { env: input.env, stdio, detached: true, windowsHide: true },
  }
}

export const summarizeInstallOutput = (raw: string): string => {
  const lines = renderCarriageReturns(raw)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  while (lines.length > 0 && lines[0] === '') lines.shift()
  const tail = lines.slice(-MAX_OUTPUT_LINES).join('\n')
  if (tail.length <= MAX_OUTPUT_CHARS) return tail
  const sliced = tail.slice(-MAX_OUTPUT_CHARS)
  const first = sliced.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? sliced.slice(1) : sliced
}

// Merged stdout+stderr tail bounded to `MAX_INSTALL_CAPTURE_CHARS`, decoding UTF-8 across chunks.
export const attachInstallOutputCapture = (
  child: ChildProcess,
  append: (text: string) => void
): void => {
  let buffer = ''
  const onChunk = (decoder: StringDecoder, chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    if (!text) return
    buffer = trimRingBuffer(buffer + text, MAX_INSTALL_CAPTURE_CHARS)
    append(buffer)
  }
  const outDecoder = new StringDecoder('utf8')
  const errDecoder = new StringDecoder('utf8')
  child.stdout?.on('data', (chunk: Buffer | string) => onChunk(outDecoder, chunk))
  child.stderr?.on('data', (chunk: Buffer | string) => onChunk(errDecoder, chunk))
  child.stdout?.on('error', () => undefined)
  child.stderr?.on('error', () => undefined)
}

// Signals the detached POSIX process group (`-pid`) led by the installer shell we spawned.
export const killPosixInstallGroup = (pid: number, signal: NodeJS.Signals): void => {
  if (isValidSpawnedPid(pid)) process.kill(-pid, signal)
}

export const toInstallError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error))

export interface InstallOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  spawnError?: Error
}

export const resolveInstallError = (input: {
  job: CliInstallJob
  outcome: InstallOutcome
  timedOut: boolean
  timeoutMs: number
  presets: CommandPreset[] | null
  refreshError?: string
}): string | undefined => {
  const { job, outcome, presets, refreshError } = input
  if (outcome.spawnError) return `Failed to run "${job.command}": ${outcome.spawnError.message}`
  if (input.timedOut) {
    return `Timed out after ${Math.round(input.timeoutMs / 1000)}s; the install process was terminated`
  }
  if (outcome.code !== 0) {
    return outcome.code === null
      ? `Command terminated by signal ${outcome.signal ?? 'unknown'}`
      : `Command exited with code ${outcome.code}`
  }
  if (refreshError) {
    return `Command exited with code 0, but the installation could not be verified after refreshing PATH: ${refreshError}`
  }
  if (presets === null) return undefined
  if (presets.find((p) => p.id === job.preset_id)?.installed === true) return undefined
  const bin = PUBLIC_CLI_CAPABILITIES[job.preset_id]?.command ?? job.preset_id
  return job.action === 'install'
    ? `Install script exited with code 0, but "${bin}" was not detected on PATH after refreshing. Add its install directory to PATH or install it manually, then refresh.`
    : `Update command exited with code 0, but "${bin}" is no longer detected on PATH after refreshing.`
}
