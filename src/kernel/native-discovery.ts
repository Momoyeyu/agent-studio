import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNativeLaunchValue } from '../shared/native-controls.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import { stripAnsi } from './ansi.ts'
import { findCliExecutable } from './cli-probe.ts'
import { clearEffortLevels, nativeCapabilitiesFor, rememberEffortLevels } from './native-launch.ts'
import { discoverUserPath, readEnvPathKey } from './paths.ts'

/** Launch facts read from the trusted public CLI's own help output and read-only catalogs. */
export interface TrustedHelpFacts {
  version: string | null
  /** Effort values the help lists for the launch effort flag, when it lists any. */
  effort_levels: string[] | null
  /** Per-model effort levels from a verified read-only, offline source. */
  models: Array<{ id: string; effort_levels: string[] }> | null
  /** Sources that could not be read, with the reason. */
  unavailable: Array<{ what: string; reason: string }>
}

const HELP_TIMEOUT_MS = 5_000
const CATALOG_TIMEOUT_MS = 10_000
const OUTPUT_CAP_BYTES = 512 * 1024
// The offline model catalog includes large descriptions that we discard after parsing.
const CATALOG_CAP_BYTES = 4 * 1024 * 1024
const MAX_MODELS = 200

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Values listed for `flag` in help text: `(a, b)`, `[possible values: a, b]` or `<a|b>`. */
export const parseHelpEffortLevels = (help: string, flag: string): string[] | null => {
  const lines = stripAnsi(help).split(/\r?\n/)
  const flagRe = new RegExp(`(?:^|[\\s,])${escapeRe(flag)}(?=[\\s=<[]|$)`)
  const start = lines.findIndex((line) => flagRe.test(line))
  if (start < 0) return null
  const block = [lines[start] ?? '']
  for (const line of lines.slice(start + 1, start + 6)) {
    if (!line.trim() || /^\s*-{1,2}[A-Za-z]/.test(line)) break
    block.push(line)
  }
  const text = block.join(' ')
  const lists = /\((?:choices:\s*)?([^()]+)\)|\[possible values:\s*([^\]]+)\]|<([^<>]+\|[^<>]+)>/gi
  for (const match of text.matchAll(lists)) {
    const values = (match[1] ?? match[2] ?? match[3] ?? '')
      .split(/[,|]/)
      .map((value) => value.trim().replace(/^["'`]|["'`]$/g, ''))
      .filter(Boolean)
    if (values.length >= 2 && values.every(isNativeLaunchValue)) return values
  }
  return null
}

export const parseCliVersion = (text: string): string | null =>
  /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(stripAnsi(text))?.[1] ?? null

const parseJsonLoose = (text: string): unknown => {
  for (const start of [0, text.search(/[[{]/)]) {
    if (start < 0) continue
    try {
      return JSON.parse(text.slice(start))
    } catch {
      // Try the next candidate start.
    }
  }
  return null
}

const levelOf = (entry: unknown): string | null => {
  const value =
    typeof entry === 'string'
      ? entry
      : ((entry as { effort?: unknown; level?: unknown } | null)?.effort ??
        (entry as { level?: unknown } | null)?.level)
  return typeof value === 'string' && isNativeLaunchValue(value) ? value : null
}

/** Per-model reasoning levels from `codex debug models` JSON (an array or `{ models }`). */
export const parseCodexModels = (stdout: string): TrustedHelpFacts['models'] => {
  const parsed = parseJsonLoose(stdout)
  const list = Array.isArray(parsed) ? parsed : (parsed as { models?: unknown } | null)?.models
  if (!Array.isArray(list)) return null
  const models: Array<{ id: string; effort_levels: string[] }> = []
  for (const raw of list.slice(0, MAX_MODELS)) {
    const model = raw as { slug?: unknown; id?: unknown; supported_reasoning_levels?: unknown }
    const id = typeof model?.slug === 'string' ? model.slug : model?.id
    const levels = Array.isArray(model?.supported_reasoning_levels)
      ? model.supported_reasoning_levels.map(levelOf).filter((level) => level !== null)
      : []
    if (
      typeof id === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id) &&
      levels.length
    ) {
      models.push({ id, effort_levels: [...new Set(levels)] })
    }
  }
  return models.length > 0 ? models : null
}

/** Read-only, offline per-model catalogs, run in the same isolated homes as `--help`. */
const MODEL_CATALOGS: Record<string, { args: string[]; label: string }> = {
  codex: { args: ['debug', 'models'], label: '`codex debug models`' },
}

// Help is independent of the user's project or launch profile. Pass only the essentials for
// locating system programs, including the Windows command processor for npm shims.
const isolatedEnv = (home: string, path: string): NodeJS.ProcessEnv => {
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

/** Runs the trusted binary with fixed arguments: no shell, hard timeout, capped output. */
const runTrusted = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeout: number,
  maxBuffer = OUTPUT_CAP_BYTES
) =>
  new Promise<string>((resolve) => {
    // npm shims on Windows are batch files, which only cmd.exe can run; the path comes from PATH.
    const isBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)
    try {
      execFile(
        isBatch ? env.ComSpec || 'cmd.exe' : file,
        isBatch ? ['/d', '/s', '/c', `"${file}" ${args.join(' ')}`] : args,
        {
          env,
          cwd,
          timeout,
          killSignal: 'SIGKILL',
          maxBuffer,
          windowsHide: true,
          windowsVerbatimArguments: isBatch,
          encoding: 'utf8',
        },
        (error, stdout, stderr) =>
          resolve(error ? '' : String(stdout || stderr || '').slice(0, maxBuffer))
      )
    } catch {
      resolve('')
    }
  })

type HelpSnapshot = { stamp: string; facts: TrustedHelpFacts }
const helpCache = new Map<string, HelpSnapshot>()
const inFlight = new Map<string, Promise<TrustedHelpFacts | null>>()

/**
 * Bounded, isolated `--help` read of the trusted public CLI for a brand, resolved by its bare
 * command name on the user PATH. Never a wrapper, alias, preset or custom startup command; the
 * environment is limited to system paths and throwaway homes, and the
 * process runs in an empty directory, so no project hooks or files are involved. Results are
 * cached per binary (realpath, mtime, size). Returns `null` when the CLI cannot be read.
 */
const probeHelp = async (brand: string, refresh: boolean): Promise<HelpSnapshot | null> => {
  const command = PUBLIC_CLI_CAPABILITIES[brand]?.command
  if (!command) return null
  const path = await discoverUserPath()
  const found = findCliExecutable(command, { PATH: path }, process.platform)
  if (!found) return null
  let binary: string
  let stamp: string
  try {
    binary = realpathSync(found)
    const stat = statSync(binary)
    stamp = `${binary}\u0000${stat.mtimeMs}\u0000${stat.size}`
  } catch {
    return null
  }
  const cached = helpCache.get(brand)
  if (!refresh && cached?.stamp === stamp) return cached
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'studio-cli-help-')))
  try {
    const env = isolatedEnv(home, path)
    // Codex requires an explicitly supplied home to exist, even for offline metadata.
    if (brand === 'codex' && env.CODEX_HOME) mkdirSync(env.CODEX_HOME, { mode: 0o700 })
    const help = await runTrusted(binary, ['--help'], env, home, HELP_TIMEOUT_MS)
    if (!help.trim()) return null
    const effort = nativeCapabilitiesFor(brand)?.effort
    const facts: TrustedHelpFacts = {
      version: parseCliVersion(await runTrusted(binary, ['--version'], env, home, HELP_TIMEOUT_MS)),
      // A `--config key=value` effort is generic in help, so only a dedicated flag lists levels.
      effort_levels: effort && !effort.key ? parseHelpEffortLevels(help, effort.flag) : null,
      models: null,
      unavailable: [],
    }
    const catalog = MODEL_CATALOGS[brand]
    if (catalog) {
      facts.models = parseCodexModels(
        await runTrusted(binary, catalog.args, env, home, CATALOG_TIMEOUT_MS, CATALOG_CAP_BYTES)
      )
      if (!facts.models) {
        facts.unavailable.push({
          what: 'per-model effort levels',
          reason: `${catalog.label} could not be read offline in an isolated home.`,
        })
      }
    }
    return { stamp, facts }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

/** Replace the help, model list and validators together. Concurrent callers share one probe. */
export const readTrustedHelp = (
  brand: string,
  { refresh = false }: { refresh?: boolean } = {}
): Promise<TrustedHelpFacts | null> => {
  const current = inFlight.get(brand)
  if (current) return current
  const pending = probeHelp(brand, refresh)
    .catch(() => null)
    .then((snapshot) => {
      if (snapshot && snapshot === helpCache.get(brand)) return snapshot.facts
      clearEffortLevels(brand)
      if (!snapshot) {
        helpCache.delete(brand)
        return null
      }
      const { facts } = snapshot
      if (facts.effort_levels) rememberEffortLevels(brand, null, facts.effort_levels)
      for (const model of facts.models ?? [])
        rememberEffortLevels(brand, model.id, model.effort_levels)
      helpCache.set(brand, snapshot)
      return facts
    })
    .finally(() => inFlight.delete(brand))
  inFlight.set(brand, pending)
  return pending
}

/** The last verified per-model effort levels for a brand, or `null` when none were read. */
export const discoveredModels = (brand: string): TrustedHelpFacts['models'] =>
  helpCache.get(brand)?.facts.models ?? null
