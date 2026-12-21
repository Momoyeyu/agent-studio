import { parseCliCommand, resolveNodeBrand } from '../shared/node-config.ts'
import {
  normalizeExecutableName,
  PUBLIC_CLI_CAPABILITIES,
  skipCommandEnvPrefix,
  splitCommandLine,
} from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  DiscoveredModel,
  PresetModelsResult,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { discoverAgy } from './model-discovery/agy.ts'
import { discoverClaude } from './model-discovery/claude.ts'
import { discoverCodex } from './model-discovery/codex.ts'
import {
  type DiscoveryContext,
  type DiscoveryPaths,
  type PresetModelSource,
  resolveDiscoveryPaths,
} from './model-discovery/context.ts'
import { discoverGemini } from './model-discovery/gemini.ts'
import { discoverKimi } from './model-discovery/kimi.ts'
import {
  areDiscoveredModelsEquivalent,
  resolveDiscoveredModelId,
} from './model-discovery/normalize.ts'
import { discoverOpencode } from './model-discovery/opencode.ts'
import { discoverQwen } from './model-discovery/qwen.ts'
import {
  BUILTIN_MODELS,
  EXPLICIT_DIR_ENV_KEYS,
  GENERIC_MODEL_ENV_KEYS,
  GENERIC_MODEL_LIST_ENV_KEYS,
  ModelCollector,
  makeEnvLookup,
} from './model-discovery/shared.ts'
import { resolveSessionCapturePreset } from './presets.ts'

export type { PresetModelSource }
export { areDiscoveredModelsEquivalent, resolveDiscoveredModelId }

export interface DiscoverPresetModelsOptions {
  recentModels?: string[]
  defaultOnly?: boolean
}

interface DiskModelsResult {
  models: DiscoveredModel[]
  configDefault: string | null
  suppressBuiltins: boolean
}

const DEFAULT_MODEL_CACHE_TTL_MS = 1500
const DEFAULT_MODEL_CACHE_MAX = 64
const defaultModelCache = new Map<string, { at: number; result: DiskModelsResult }>()

const runBrandDiscovery = (
  brand: string,
  ctx: DiscoveryContext,
  defaultOnly: boolean
): DiskModelsResult => {
  let suppressBuiltins = false
  switch (brand) {
    case 'codex':
      discoverCodex(ctx, defaultOnly)
      break
    case 'claude':
      suppressBuiltins = discoverClaude(ctx)
      break
    case 'agy':
      discoverAgy(ctx)
      break
    case 'kimi':
      discoverKimi(ctx, defaultOnly)
      break
    case 'gemini':
      discoverGemini(ctx)
      break
    case 'opencode':
      discoverOpencode(ctx)
      break
    case 'qwen':
      discoverQwen(ctx)
      break
  }
  return { models: ctx.collector.list(), configDefault: null, suppressBuiltins }
}

const readDiskModels = (
  brand: string,
  paths: DiscoveryPaths,
  defaultOnly: boolean
): DiskModelsResult => {
  // Node static-model probes run per recruited node; reuse resolved config reads briefly across a
  // batch. Explicit UI model-list requests (defaultOnly=false) always read fresh from disk.
  const key = defaultOnly ? JSON.stringify([brand, paths]) : ''
  const now = Date.now()
  const cached = defaultOnly ? defaultModelCache.get(key) : undefined
  if (cached && now - cached.at < DEFAULT_MODEL_CACHE_TTL_MS) return cached.result

  const collector = new ModelCollector()
  let configDefault: string | null = null
  const ctx: DiscoveryContext = {
    ...paths,
    collector,
    setDefault: (id) => {
      if (!configDefault && id?.trim()) configDefault = id.trim()
    },
    hasDefault: () => defaultOnly && configDefault !== null,
  }
  const discovered = runBrandDiscovery(brand, ctx, defaultOnly)
  const result: DiskModelsResult = { ...discovered, configDefault }

  if (defaultOnly) {
    if (defaultModelCache.size >= DEFAULT_MODEL_CACHE_MAX) defaultModelCache.clear()
    defaultModelCache.set(key, { at: now, result })
  }
  return result
}

const BRAND_MODEL_ENV_KEYS: Record<string, readonly string[]> = {
  claude: ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL'],
  codex: ['CODEX_MODEL', 'OPENAI_MODEL'],
  gemini: ['GEMINI_MODEL'],
  qwen: ['QWEN_MODEL'],
  kimi: ['KIMI_MODEL'],
  opencode: ['OPENCODE_MODEL'],
  agy: ['GEMINI_MODEL', 'ANTIGRAVITY_MODEL'],
}

export const discoverPresetModels = (
  preset: PresetModelSource,
  options: DiscoverPresetModelsOptions = {}
): PresetModelsResult => {
  const rootId = preset.base_preset_id ?? preset.id
  const brand = PUBLIC_CLI_CAPABILITIES[rootId]?.brand ?? rootId
  const defaultOnly = options.defaultOnly === true
  const collector = new ModelCollector()
  const env = makeEnvLookup(preset.env ?? {})
  const { paths, cliModel } = resolveDiscoveryPaths(preset, brand)

  const disk = readDiskModels(brand, paths, defaultOnly)
  for (const model of disk.models) collector.add(model)
  const configDefault = disk.configDefault

  const presetEnv = preset.env ?? {}
  let envDefault: string | null = null
  for (const key of BRAND_MODEL_ENV_KEYS[brand] ?? GENERIC_MODEL_ENV_KEYS) {
    const value = env(key)
    if (!value) continue
    const presetValue = presetEnv[key]?.trim()
    if (!envDefault && presetValue) envDefault = presetValue
    collector.add({ id: value })
  }
  for (const key of GENERIC_MODEL_LIST_ENV_KEYS) {
    const value = env(key)
    if (!value) continue
    for (const item of value.split(/[,\r\n]+/)) {
      collector.add({ id: item })
    }
  }
  collector.add({ id: cliModel })

  for (const recent of options.recentModels ?? []) {
    collector.add({ id: recent }, 'recent')
  }

  if (!disk.suppressBuiltins && !defaultOnly) {
    for (const builtin of BUILTIN_MODELS[brand] ?? []) {
      collector.add({ id: builtin }, 'builtin')
    }
  }

  return {
    models: collector.list(),
    default_model: cliModel ?? envDefault ?? configDefault,
  }
}

// Only forward config-location variables from the inherited process env; model env vars are
// matched per-brand above so a generic shell `MODEL=...` or another provider's key never leaks
// into unrelated CLIs.
const FORWARDED_DISCOVERY_ENV_KEYS = new Set<string>([
  ...EXPLICIT_DIR_ENV_KEYS,
  'XDG_CONFIG_HOME',
  'OPENCODE_CONFIG',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
])

export interface DiscoverNodeDefaultModelInput {
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>
  preset?: CommandPreset | null
  presets?: readonly CommandPreset[]
  baseHome?: string
  processEnv?: NodeJS.ProcessEnv
}

export const discoverNodeDefaultModel = (input: DiscoverNodeDefaultModelInput): string | null => {
  const procEnv = input.processEnv ?? process.env
  const presets = input.presets ?? []
  const {
    brand,
    preset: resolvedPreset,
    matchedPreset,
  } = resolveNodeBrand(input.node, input.preset, presets)
  const startup = input.node.startup_command?.trim()
  const parsed = startup ? parseCliCommand(startup, brand, matchedPreset) : null
  const presetEnv = resolvedPreset?.env ?? {}
  const inlineEnv = parsed?.inlineEnv ?? {}

  const lookupEnv = (key: string): string | undefined =>
    inlineEnv[key]?.trim() || presetEnv[key]?.trim() || procEnv[key]?.trim() || undefined

  for (const key of BRAND_MODEL_ENV_KEYS[brand] ?? GENERIC_MODEL_ENV_KEYS) {
    const value = lookupEnv(key)
    if (value) return value
  }

  const mergedEnv: Record<string, string> = {}
  for (const key of FORWARDED_DISCOVERY_ENV_KEYS) {
    const value = procEnv[key]?.trim()
    if (value) mergedEnv[key] = value
  }
  if (input.baseHome) {
    mergedEnv.HOME = input.baseHome
    mergedEnv.USERPROFILE = input.baseHome
  }
  Object.assign(mergedEnv, presetEnv, inlineEnv)

  const args = parsed && startup ? parsed.args : (resolvedPreset?.args ?? [])

  let command =
    matchedPreset && !matchedPreset.is_builtin
      ? matchedPreset.command
      : (input.preset?.command ?? resolvedPreset?.command ?? brand)
  if (startup && normalizeExecutableName(command) === brand) {
    const tokens = splitCommandLine(startup)
    const firstExecutable = tokens[skipCommandEnvPrefix(tokens)]
    if (firstExecutable && normalizeExecutableName(firstExecutable) !== brand) {
      command = firstExecutable
    }
  }

  const effectivePreset: CommandPreset = {
    id: resolvedPreset?.base_preset_id ?? resolvedPreset?.id ?? brand,
    base_preset_id: brand,
    display_name: resolvedPreset?.display_name ?? brand,
    command,
    args,
    env: mergedEnv,
    is_builtin: resolvedPreset?.is_builtin ?? true,
    created_at: 0,
    updated_at: 0,
  }

  return discoverPresetModels(effectivePreset, { defaultOnly: true }).default_model
}

export interface SessionModelCatalog {
  brand: string
  resolve: (raw: string) => string
  isEquivalent: (a: string | null | undefined, b: string | null | undefined) => boolean
}

const SESSION_MODEL_CATALOG_TTL_MS = 5000

export const createSessionModelCatalog = (
  preset: PresetModelSource | null | undefined,
  brand: string
): SessionModelCatalog => {
  let cached: readonly DiscoveredModel[] | null = null
  let cachedAt = 0
  const models = (): readonly DiscoveredModel[] => {
    const now = Date.now()
    if (cached && now - cachedAt < SESSION_MODEL_CATALOG_TTL_MS) return cached
    if (preset) {
      try {
        cached = discoverPresetModels(preset).models
        cachedAt = now
        return cached
      } catch {
        // Fall back to builtin IDs when discovery fails.
      }
    }
    return (BUILTIN_MODELS[brand] ?? []).map((id) => ({ id, source: 'builtin' as const }))
  }
  return {
    brand,
    resolve: (raw) => resolveDiscoveredModelId(raw, models(), brand),
    isEquivalent: (a, b) => areDiscoveredModelsEquivalent(a, b, models(), brand),
  }
}

export const backfillStaticNodeModels = (
  db: StudioDb,
  probed: Set<string>,
  nodes: AgentNode[],
  presets: CommandPreset[]
): void => {
  for (const node of nodes) {
    if (probed.has(node.id)) continue
    probed.add(node.id)
    if (node.detected_model || node.detected_model_source) continue
    const detected = detectStaticNodeModel(db, node, presets)
    if (!detected) continue
    db.updateNode(node.id, { detected_model: detected, detected_model_source: 'config' })
    node.detected_model = detected
    node.detected_model_source = 'config'
  }
}

export const detectStaticNodeModel = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  presets: CommandPreset[] = db.listPresets()
): string | null => {
  try {
    const { brand } = resolveNodeBrand(node, null, presets)
    const preset = resolveSessionCapturePreset(db, node, brand, presets)
    return discoverNodeDefaultModel({ node, preset, presets })
  } catch {
    return null
  }
}

export const staticModelFields = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  presets?: CommandPreset[]
): { detected_model: string | null; detected_model_source: 'config' | null } => {
  const detected = detectStaticNodeModel(db, node, presets)
  return { detected_model: detected, detected_model_source: detected ? 'config' : null }
}

export const refreshStaticNodeModel = (
  db: StudioDb,
  node: AgentNode,
  hasInitialSession: boolean,
  presets: CommandPreset[] = db.listPresets()
): boolean => {
  if (hasInitialSession && node.detected_model_source === 'session') {
    return false
  }
  const staticModel = detectStaticNodeModel(db, node, presets)
  if (
    staticModel === (node.detected_model ?? null) &&
    (!staticModel || node.detected_model_source === 'config')
  ) {
    return false
  }
  db.updateNode(node.id, {
    detected_model: staticModel,
    detected_model_source: staticModel ? 'config' : null,
  })
  return true
}
