import { isNativeLaunchValue } from '../shared/native-controls.ts'
import { stripAnsi } from './ansi.ts'
import { defaultProbeSleep, type ExecFileRunner } from './cli-probe-retry.ts'
import {
  defaultTrustedProbeContext,
  type LocateCliFn,
  type ProbeOutcome,
  probeTrustedCli,
  type TrustedDiscoveryDiagnostic,
  type TrustedProbeContext,
} from './cli-trusted-probe.ts'
import { clearEffortLevels, rememberEffortLevels } from './native-launch.ts'

export type {
  TrustedDiscoveryDiagnostic,
  TrustedDiscoveryFailureKind,
} from './cli-trusted-probe.ts'

export interface TrustedHelpFacts {
  version: string | null
  effort_levels: string[] | null
  models: Array<{ id: string; effort_levels: string[] }> | null
  unavailable: Array<{ what: string; reason: string }>
}

const HELP_TIMEOUT_MS = 5_000
const CATALOG_TIMEOUT_MS = 10_000
const MAX_MODELS = 200

// Defaults unchanged per attempt (5s help/version, 10s catalog, SIGKILL); bounded retry/backoff
// (timeout/transient errors only) stays inside a clamped per-read wall budget (one-shot unref'd
// sleeps only — no polling/intervals and nothing left armed after settle).
export const TRUSTED_DISCOVERY_DEFAULTS = Object.freeze({
  helpTimeoutMs: HELP_TIMEOUT_MS,
  catalogTimeoutMs: CATALOG_TIMEOUT_MS,
  maxAttempts: 2,
  retryDelayMs: 250,
  readBudgetMs: 35_000,
})

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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
    } catch {}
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

export interface TrustedDiscoveryDeps {
  platform?: NodeJS.Platform
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  locateCli?: LocateCliFn
  execFile?: ExecFileRunner
  makeHome?: () => string
  remember?: (brand: string, model: string | null, levels: readonly string[]) => void
  clearRemembered?: (brand: string) => void
  log?: (message: string, meta: Record<string, unknown>) => void
  helpTimeoutMs?: number
  catalogTimeoutMs?: number
  maxAttempts?: number
  retryDelayMs?: number
  readBudgetMs?: number
}

export interface TrustedDiscovery {
  read: (brand: string, options?: { refresh?: boolean }) => Promise<TrustedHelpFacts | null>
  models: (brand: string) => TrustedHelpFacts['models']
  diagnostics: (brand?: string) => TrustedDiscoveryDiagnostic[]
}

type FailureEpisode = { stamp: string | null; diag: TrustedDiscoveryDiagnostic }

type SnapshotStore = {
  cache: Map<string, { stamp: string; facts: TrustedHelpFacts }>
  inFlight: Map<string, Promise<TrustedHelpFacts | null>>
  failures: Map<string, FailureEpisode>
  remember: (brand: string, model: string | null, levels: readonly string[]) => void
  clearRemembered: (brand: string) => void
  log: (message: string, meta: Record<string, unknown>) => void
}

const GENERIC_HELP_FAILURE = 'The trusted CLI help could not be read.'

export const describeDiscoveryFailure = (
  diag?: Pick<TrustedDiscoveryDiagnostic, 'kind' | 'attempts' | 'transient'>
): string => {
  if (!diag?.transient) return GENERIC_HELP_FAILURE
  let cause = 'transient launch error while probing'
  if (diag.kind === 'budget_exhausted') cause = 'read time budget exhausted while probing'
  else if (diag.kind === 'transient_exhausted')
    cause = 'timed out while probing (or transient error)'
  return `${GENERIC_HELP_FAILURE.slice(0, -1)} (${cause}; ${diag.attempts} attempts; same-binary hints kept, retried on next refresh).`
}

const sameEpisode = (previous: FailureEpisode | undefined, next: FailureEpisode): boolean =>
  previous !== undefined &&
  previous.stamp === next.stamp &&
  previous.diag.kind === next.diag.kind &&
  previous.diag.command === next.diag.command &&
  previous.diag.code === next.diag.code &&
  previous.diag.transient === next.diag.transient

// Metadata-only log-once per episode (direct field compare; no path-bearing keys or output).
const recordEpisode = (store: SnapshotStore, episode: FailureEpisode): void => {
  const continuing = sameEpisode(store.failures.get(episode.diag.brand), episode)
  store.failures.set(episode.diag.brand, episode)
  if (continuing) return
  const { brand, kind, command, attempts, code, transient } = episode.diag
  store.log('[cli-discovery] trusted CLI probe failed; will retry on next refresh', {
    brand,
    kind,
    command,
    attempts,
    code,
    transient,
  })
}

// Transient/budget-exhausted failures never cache negatives and preserve hints ONLY for the
// identical binary stamp (never across stamp changes); other failures retire hints as before.
const applyOutcome = (
  store: SnapshotStore,
  brand: string,
  outcome: ProbeOutcome
): TrustedHelpFacts | null => {
  if (outcome.kind === 'cached') return store.cache.get(brand)?.facts ?? null
  if (outcome.kind === 'ok') {
    store.clearRemembered(brand)
    if (outcome.facts.effort_levels) store.remember(brand, null, outcome.facts.effort_levels)
    for (const model of outcome.facts.models ?? []) {
      store.remember(brand, model.id, model.effort_levels)
    }
    store.cache.set(brand, { stamp: outcome.stamp, facts: outcome.facts })
    if (outcome.diag) recordEpisode(store, { stamp: outcome.stamp, diag: outcome.diag })
    else store.failures.delete(brand)
    return outcome.facts
  }
  const keepSameStampHints =
    outcome.record.transient &&
    outcome.stamp !== null &&
    store.cache.get(brand)?.stamp === outcome.stamp
  if (!keepSameStampHints) {
    store.clearRemembered(brand)
    store.cache.delete(brand)
  }
  recordEpisode(store, { stamp: outcome.stamp, diag: outcome.record })
  return null
}

const toProbeContext = (deps: TrustedDiscoveryDeps): TrustedProbeContext => {
  const platform = deps.platform ?? process.platform
  const now = deps.now ?? Date.now
  const base = defaultTrustedProbeContext(platform, now)
  return {
    ...base,
    ...(deps.sleep ? { sleep: deps.sleep } : { sleep: defaultProbeSleep }),
    ...(deps.locateCli ? { locateCli: deps.locateCli } : {}),
    ...(deps.execFile ? { execFileImpl: deps.execFile } : {}),
    ...(deps.makeHome ? { makeHome: deps.makeHome } : {}),
    helpTimeoutMs: deps.helpTimeoutMs ?? TRUSTED_DISCOVERY_DEFAULTS.helpTimeoutMs,
    catalogTimeoutMs: deps.catalogTimeoutMs ?? TRUSTED_DISCOVERY_DEFAULTS.catalogTimeoutMs,
    maxAttempts: deps.maxAttempts ?? TRUSTED_DISCOVERY_DEFAULTS.maxAttempts,
    retryDelayMs: deps.retryDelayMs ?? TRUSTED_DISCOVERY_DEFAULTS.retryDelayMs,
    readBudgetMs: deps.readBudgetMs ?? TRUSTED_DISCOVERY_DEFAULTS.readBudgetMs,
    parsers: {
      version: parseCliVersion,
      effortLevels: parseHelpEffortLevels,
      codexModels: parseCodexModels,
    },
  }
}

export const createTrustedDiscovery = (deps: TrustedDiscoveryDeps = {}): TrustedDiscovery => {
  const ctx = toProbeContext(deps)
  const store: SnapshotStore = {
    cache: new Map(),
    inFlight: new Map(),
    failures: new Map(),
    remember: deps.remember ?? rememberEffortLevels,
    clearRemembered: deps.clearRemembered ?? clearEffortLevels,
    log: deps.log ?? ((message, meta) => console.warn(message, meta)),
  }
  const runProbe = async (brand: string, refresh: boolean) => {
    try {
      const outcome = await probeTrustedCli(ctx, brand, refresh, store.cache.get(brand)?.stamp)
      return applyOutcome(store, brand, outcome)
    } catch {
      store.failures.delete(brand)
      store.clearRemembered(brand)
      store.cache.delete(brand)
      return null
    }
  }
  const read = (
    brand: string,
    { refresh = false }: { refresh?: boolean } = {}
  ): Promise<TrustedHelpFacts | null> => {
    const current = store.inFlight.get(brand)
    if (current) return current
    const pending = runProbe(brand, refresh).finally(() => store.inFlight.delete(brand))
    store.inFlight.set(brand, pending)
    return pending
  }
  return {
    read,
    models: (brand) => store.cache.get(brand)?.facts.models ?? null,
    diagnostics: (brand) =>
      [...store.failures.values()]
        .filter((entry) => brand === undefined || entry.diag.brand === brand)
        .map((entry) => ({ ...entry.diag })),
  }
}

const defaultDiscovery = createTrustedDiscovery()

export const readTrustedHelp = (
  brand: string,
  options: { refresh?: boolean } = {}
): Promise<TrustedHelpFacts | null> => defaultDiscovery.read(brand, options)

export const discoveredModels = (brand: string): TrustedHelpFacts['models'] =>
  defaultDiscovery.models(brand)

export const readTrustedDiscoveryDiagnostics = (brand?: string): TrustedDiscoveryDiagnostic[] =>
  defaultDiscovery.diagnostics(brand)
