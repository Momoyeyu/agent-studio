import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import { findCliExecutable } from './cli-probe.ts'
import {
  defaultProbeSleep,
  type ExecFileRunner,
  type ProbeCommandResult,
  runBoundedProbeCommand,
} from './cli-probe-retry.ts'
import { nativeCapabilitiesFor } from './native-launch.ts'
import { discoverUserPath, readEnvPathKey } from './paths.ts'

export type TrustedDiscoveryFailureKind =
  | 'unsupported'
  | 'missing_binary'
  | 'empty_output'
  | 'deterministic_error'
  | 'transient_exhausted'
  | 'budget_exhausted'

// Metadata-only failure diagnostic (never contains binary paths, stamps, env, output, or temp homes).
export interface TrustedDiscoveryDiagnostic {
  brand: string
  kind: TrustedDiscoveryFailureKind
  command: string
  attempts: number
  code: string | null
  transient: boolean
  failedAt: number
}

const PROBE_LIMITS = Object.freeze({
  OUTPUT_CAP_BYTES: 512 * 1024,
  CATALOG_CAP_BYTES: 4 * 1024 * 1024,
})

const MODEL_CATALOGS: Record<string, { args: string[]; label: string }> = {
  codex: { args: ['debug', 'models'], label: '`codex debug models`' },
}

type LocatedBinary = {
  found: { binary: string; mtimeMs: number; size: number } | null
  path: string
}

export type LocateCliFn = (
  brand: string
) => Promise<{ binary: string; mtimeMs: number; size: number } | null>

type ParsedModel = { id: string; effort_levels: string[] }

interface ProbedFacts {
  version: string | null
  effort_levels: string[] | null
  models: ParsedModel[] | null
  unavailable: Array<{ what: string; reason: string }>
}

export type ProbeOutcome =
  | { kind: 'cached'; stamp: string }
  | {
      kind: 'ok'
      stamp: string
      facts: ProbedFacts
      diag: TrustedDiscoveryDiagnostic | null
    }
  | { kind: 'failure'; stamp: string | null; record: TrustedDiscoveryDiagnostic }

export interface TrustedProbeContext {
  platform: NodeJS.Platform
  now: () => number
  sleep: (ms: number) => Promise<void>
  locateCli?: LocateCliFn
  execFileImpl?: ExecFileRunner
  makeHome: () => string
  helpTimeoutMs: number
  catalogTimeoutMs: number
  maxAttempts: number
  retryDelayMs: number
  readBudgetMs: number
  parsers: {
    version: (text: string) => string | null
    effortLevels: (help: string, flag: string) => string[] | null
    codexModels: (stdout: string) => ParsedModel[] | null
  }
}

const isolatedCliEnv = (home: string, path: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  env[readEnvPathKey(env, process.platform)] = path
  return {
    ...env,
    LANG: 'en_US.UTF-8',
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    HOME: home,
    PWD: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    KIMI_CODE_HOME: join(home, '.kimi-code'),
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    KIMI_DISABLE_TELEMETRY: '1',
    NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  }
}

const defaultMakeHome = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'studio-cli-help-')))

export const defaultTrustedProbeContext = (
  platform: NodeJS.Platform,
  now: () => number
): Pick<TrustedProbeContext, 'platform' | 'now' | 'sleep' | 'makeHome'> => ({
  platform,
  now,
  sleep: defaultProbeSleep,
  makeHome: defaultMakeHome,
})

const locateDefault = async (brand: string, platform: NodeJS.Platform): Promise<LocatedBinary> => {
  const path = await discoverUserPath()
  const command = PUBLIC_CLI_CAPABILITIES[brand]?.command
  if (!command) return { found: null, path }
  const found = findCliExecutable(
    command,
    { [readEnvPathKey(process.env, platform)]: path },
    platform
  )
  if (!found) return { found: null, path }
  const binary = realpathSync(found)
  const stat = statSync(binary)
  if (!stat.isFile()) return { found: null, path }
  return { found: { binary, mtimeMs: stat.mtimeMs, size: stat.size }, path }
}

const resolveLocated = async (ctx: TrustedProbeContext, brand: string): Promise<LocatedBinary> => {
  try {
    if (!ctx.locateCli) return await locateDefault(brand, ctx.platform)
    const envKey = readEnvPathKey(process.env, ctx.platform)
    return { found: await ctx.locateCli(brand), path: process.env[envKey] ?? '' }
  } catch {
    return { found: null, path: '' }
  }
}

const draftForCommand = (
  brand: string,
  args: readonly string[],
  result: Extract<ProbeCommandResult, { ok: false }>,
  failedAt: number
): TrustedDiscoveryDiagnostic => {
  const transient = result.kind !== 'deterministic' || result.budgetExhausted
  let kind: TrustedDiscoveryFailureKind = 'deterministic_error'
  if (result.budgetExhausted) kind = 'budget_exhausted'
  else if (transient) kind = 'transient_exhausted'
  return {
    brand,
    kind,
    command: args.join(' '),
    attempts: result.attempts,
    code: result.code,
    transient,
    failedAt,
  }
}

const simpleFailure = (
  brand: string,
  kind: TrustedDiscoveryFailureKind,
  transient: boolean,
  failedAt: number,
  attempts = 0
): TrustedDiscoveryDiagnostic => ({
  brand,
  kind,
  command: '--help',
  attempts,
  code: null,
  transient,
  failedAt,
})

const runCmd = (
  ctx: TrustedProbeContext,
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  home: string,
  deadlineMs: number,
  timeoutMs: number,
  maxBuffer: number
): Promise<ProbeCommandResult> =>
  runBoundedProbeCommand({
    file: binary,
    args,
    env,
    cwd: home,
    timeoutMs,
    maxBuffer,
    deadlineMs,
    platform: ctx.platform,
    now: ctx.now,
    sleep: ctx.sleep,
    ...(ctx.execFileImpl ? { execFileImpl: ctx.execFileImpl } : {}),
    maxAttempts: ctx.maxAttempts,
    retryDelayMs: ctx.retryDelayMs,
  })

const readCatalog = async (
  ctx: TrustedProbeContext,
  brand: string,
  binary: string,
  env: NodeJS.ProcessEnv,
  home: string,
  deadlineMs: number,
  facts: ProbedFacts
): Promise<TrustedDiscoveryDiagnostic | null> => {
  const catalog = MODEL_CATALOGS[brand]
  if (!catalog) return null
  const result = await runCmd(
    ctx,
    binary,
    catalog.args,
    env,
    home,
    deadlineMs,
    ctx.catalogTimeoutMs,
    PROBE_LIMITS.CATALOG_CAP_BYTES
  )
  facts.models = result.ok ? ctx.parsers.codexModels(result.output) : null
  if (!facts.models) {
    facts.unavailable.push({
      what: 'per-model effort levels',
      reason: `${catalog.label} could not be read offline in an isolated home.`,
    })
  }
  if (result.ok) return null
  const diag = draftForCommand(brand, catalog.args, result, ctx.now())
  return diag.transient ? diag : null
}

// Pure bounded probe (throwaway home always cleaned up; SIGKILL per attempt via cli-probe-retry).
export const probeTrustedCli = async (
  ctx: TrustedProbeContext,
  brand: string,
  refresh: boolean,
  cachedStamp: string | undefined
): Promise<ProbeOutcome> => {
  if (!PUBLIC_CLI_CAPABILITIES[brand]?.command) {
    return {
      kind: 'failure',
      stamp: null,
      record: simpleFailure(brand, 'unsupported', false, ctx.now()),
    }
  }
  const { found, path } = await resolveLocated(ctx, brand)
  if (!found) {
    return {
      kind: 'failure',
      stamp: null,
      record: simpleFailure(brand, 'missing_binary', false, ctx.now()),
    }
  }
  const stamp = `${found.binary} ${found.mtimeMs} ${found.size}`
  if (!refresh && cachedStamp === stamp) return { kind: 'cached', stamp }
  const home = ctx.makeHome()
  const deadlineMs = ctx.now() + ctx.readBudgetMs
  try {
    const env = isolatedCliEnv(home, path)
    if (brand === 'codex' && env.CODEX_HOME) mkdirSync(env.CODEX_HOME, { mode: 0o700 })
    const help = await runCmd(
      ctx,
      found.binary,
      ['--help'],
      env,
      home,
      deadlineMs,
      ctx.helpTimeoutMs,
      PROBE_LIMITS.OUTPUT_CAP_BYTES
    )
    if (!help.ok) {
      return {
        kind: 'failure',
        stamp,
        record: draftForCommand(brand, ['--help'], help, ctx.now()),
      }
    }
    if (!help.output.trim()) {
      return {
        kind: 'failure',
        stamp,
        record: simpleFailure(brand, 'empty_output', false, ctx.now(), help.attempts),
      }
    }
    const version = await runCmd(
      ctx,
      found.binary,
      ['--version'],
      env,
      home,
      deadlineMs,
      ctx.helpTimeoutMs,
      PROBE_LIMITS.OUTPUT_CAP_BYTES
    )
    const effort = nativeCapabilitiesFor(brand)?.effort
    const facts: ProbedFacts = {
      version: ctx.parsers.version(version.ok ? version.output : ''),
      effort_levels:
        effort && !effort.key ? ctx.parsers.effortLevels(help.output, effort.flag) : null,
      models: null,
      unavailable: [],
    }
    const diag = await readCatalog(ctx, brand, found.binary, env, home, deadlineMs, facts)
    return { kind: 'ok', stamp, facts, diag }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
