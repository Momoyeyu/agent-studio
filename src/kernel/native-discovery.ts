import { execFile } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNativeLaunchValue } from '../shared/native-controls.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { AgentNode, NativeCommandBlock, NativeCommandInfo } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { findCliExecutable } from './cli-probe.ts'
import { probeComposerDraft } from './composer-draft-probe.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { nativeLiveBlock } from './native-guards.ts'
import {
  clearEffortLevels,
  nativeCapabilitiesFor,
  presetBrand,
  rememberEffortLevels,
} from './native-launch.ts'
import { discoverUserPath, readEnvPathKey } from './paths.ts'
import { hasProtectedInput } from './pty-types.ts'
import type { StudioService } from './service.ts'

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

/** A palette entry as the CLI showed it. */
export type ObservedCommand = Pick<NativeCommandInfo, 'name' | 'argument_hint' | 'description'>

/** Entries are valid only for the live process (`incarnation`) that showed them. */
export type PaletteObservation =
  | { incarnation: number; commands: ObservedCommand[]; evidence: string[] }
  | { blocked: string; evidence: string[] }

const HELP_TIMEOUT_MS = 5_000
const CATALOG_TIMEOUT_MS = 10_000
const OUTPUT_CAP_BYTES = 512 * 1024
const MAX_MODELS = 200
const FIELD_CHARS = 200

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
  timeout: number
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
          maxBuffer: OUTPUT_CAP_BYTES,
          windowsHide: true,
          windowsVerbatimArguments: isBatch,
          encoding: 'utf8',
        },
        (error, stdout, stderr) =>
          resolve(error ? '' : String(stdout || stderr || '').slice(0, OUTPUT_CAP_BYTES))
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
        await runTrusted(binary, catalog.args, env, home, CATALOG_TIMEOUT_MS)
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

const PALETTE_ROW_RE = /^\s*(?:[❯›>▶▸•*]\s+)?(\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?:\s+(.+))?$/
const HINT_RE = /^(?:[<[]|--?[A-Za-z]|\S*\|\S*)/

/** Palette rows (`/name  [hint]  description`) among the lines that appeared after typing `/`. */
export const parsePaletteRows = (lines: readonly string[]): ObservedCommand[] => {
  const seen = new Map<string, ObservedCommand>()
  for (const line of lines) {
    const match = PALETTE_ROW_RE.exec(stripAnsi(line).trimEnd())
    if (!match?.[1] || seen.has(match[1])) continue
    const parts = (match[2] ?? '')
      .split(/\s{2,}/)
      .map((part) => part.trim())
      .filter(Boolean)
    const hint = parts[0] && HINT_RE.test(parts[0]) ? parts.shift() : undefined
    seen.set(match[1], {
      name: match[1],
      argument_hint: hint?.slice(0, FIELD_CHARS) ?? null,
      description: parts.join(' ').slice(0, FIELD_CHARS) || null,
    })
  }
  return [...seen.values()].slice(0, 200)
}

const GUARD_MESSAGES: Partial<Record<NativeCommandBlock, string>> = {
  not_running: 'The target CLI is not running.',
  dialog_pending: 'A dialog or picker is open; it was not answered.',
  busy: 'The CLI is busy; observe it once it is idle.',
  draft_pending: 'The target has unsent input; nothing was typed.',
  queued: 'Other input is queued for the target.',
}

const PALETTE_WAIT_MS = 1_200
const PALETTE_POLL_MS = 60
const CLEAN_WAIT_MS = 1_000
const EVIDENCE_LINES = 12
const ESC = '\u001b'
const BACKSPACE = '\u007f'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Explicit, guarded live observation of a node's command palette: type `/`, read the screen,
 * dismiss with one Esc, remove our `/` with at most one Backspace, and require a clean composer.
 * Never Enter or a second Esc (Claude rewinds, Codex backtracks on a double Esc); a dialog or
 * text left behind, user typing or a replaced process means blocked, and nothing is answered.
 */
export const observeNativePalette = async (
  service: StudioService,
  node: AgentNode
): Promise<PaletteObservation> => {
  if (node.startup_command?.trim()) {
    return { blocked: 'A custom startup command is never typed into.', evidence: [] }
  }
  if (!PUBLIC_CLI_CAPABILITIES[presetBrand(service.db.listPresets(), node.preset_id)]) {
    return { blocked: 'Only a known public CLI is observed, never a shell.', evidence: [] }
  }
  const guard = nativeLiveBlock(service, node)
  const live = service.pty.liveNodes.get(node.id)
  if (guard || !live) {
    return {
      blocked: GUARD_MESSAGES[guard ?? 'not_running'] ?? 'Not observable now.',
      evidence: [],
    }
  }
  const { incarnation, userInputSeq, writer } = live
  const isSame = () =>
    service.pty.liveNodes.get(node.id) === live &&
    live.incarnation === incarnation &&
    !live.userStopped
  const untouched = () => isSame() && live.userInputSeq === userInputSeq
  const hasDialog = () =>
    Boolean(
      live.activeInteraction ||
        service.getInteraction(node.id) ||
        writer.screenState().contentBlocker
    )
  const composerClean = () => !probeComposerDraft(live.headless).hasDraft
  const lines = async () => {
    await writer.settledScreenState()
    return service.pty
      .getRenderedScreen(node.id, 40)
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean)
  }
  return writer.enqueue(async (): Promise<PaletteObservation> => {
    const ready =
      untouched() &&
      live.status === 'idle' &&
      !live.claudeWaiting &&
      !hasDialog() &&
      !hasProtectedInput(live) &&
      !hasNodeDraft(service.db.db, node.id) &&
      composerClean()
    if (!ready)
      return { blocked: 'The target changed before observing; nothing was typed.', evidence: [] }
    const before = new Set(await lines())
    if (!writer.writeKey('/')) return { blocked: 'The target CLI is not running.', evidence: [] }
    let fresh: string[] = []
    let commands: ObservedCommand[] = []
    for (
      let waited = 0;
      waited < PALETTE_WAIT_MS && commands.length === 0;
      waited += PALETTE_POLL_MS
    ) {
      await sleep(PALETTE_POLL_MS)
      fresh = (await lines()).filter((line) => !before.has(line))
      commands = parsePaletteRows(fresh)
    }
    if (commands.length > 0) {
      await sleep(PALETTE_POLL_MS * 2)
      fresh = (await lines()).filter((line) => !before.has(line))
      commands = parsePaletteRows(fresh)
    }
    const evidence = fresh.slice(-EVIDENCE_LINES).map((line) => line.slice(0, FIELD_CHARS))
    // Someone typed into the composer meanwhile: their text is not ours to delete.
    if (!untouched())
      return { blocked: 'Input or a restart interrupted the observation.', evidence }
    writer.writeKey(ESC)
    await sleep(PALETTE_POLL_MS * 2)
    await writer.settledScreenState()
    if (untouched() && !composerClean()) writer.writeKey(BACKSPACE)
    let clean = false
    for (let waited = 0; waited <= CLEAN_WAIT_MS && !clean; waited += PALETTE_POLL_MS) {
      await sleep(PALETTE_POLL_MS)
      await writer.settledScreenState()
      clean = untouched() && composerClean() && !hasDialog()
    }
    if (!isSame()) return { blocked: 'The CLI process changed during the observation.', evidence }
    if (!clean) {
      return {
        blocked:
          'The composer did not return to a clean state, or a dialog is open; nothing was answered.',
        evidence,
      }
    }
    if (commands.length === 0)
      return { blocked: 'No command palette appeared after "/".', evidence }
    return { incarnation, commands, evidence }
  })
}
