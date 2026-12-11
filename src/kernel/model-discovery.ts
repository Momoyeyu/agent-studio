import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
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
import { resolveSessionCapturePreset } from './presets.ts'

export interface DiscoverPresetModelsOptions {
  recentModels?: string[]
  defaultOnly?: boolean
}

interface ModelCandidate {
  id: string
  label?: string
  description?: string
}

const BUILTIN_MODELS: Record<string, string[]> = {
  codex: ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5-codex', 'o3'],
  claude: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'opus', 'sonnet', 'haiku'],
  gemini: ['gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  kimi: ['kimi-for-coding', 'kimi-k2-thinking', 'kimi-k2-turbo-preview'],
  agy: ['gemini-3-pro-high', 'gemini-3-flash', 'claude-sonnet-4-5'],
  qwen: ['qwen3-coder-plus', 'qwen3-coder-flash'],
}

const EXPLICIT_DIR_ENV_KEYS = [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'KIMI_CODE_HOME',
  'AGENT_STUDIO_CONFIG_DIR',
  'KIMI_HOME',
  'GEMINI_CLI_HOME',
  'QWEN_HOME',
  'OPENCODE_CONFIG_DIR',
  'ANTIGRAVITY_HOME',
] as const

const GENERIC_MODEL_ENV_KEYS = [
  'OPENAI_MODEL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_AUTO_MODE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'GEMINI_MODEL',
  'CODEX_MODEL',
  'KIMI_MODEL',
  'QWEN_MODEL',
  'OPENCODE_MODEL',
  'MODEL',
] as const

const GENERIC_MODEL_LIST_ENV_KEYS = ['CUSTOM_MODELS', 'AGENT_STUDIO_MODELS'] as const

const CLAUDE_ENV_MODEL_KEYS = new Set([
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_AUTO_MODE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
])

const SIMPLE_NAME_RE = /^[a-zA-Z0-9_-]+$/
const CONFIG_ARG_FLAGS = new Set(['--config', '--config-dir', '--settings'])
const MODEL_ARG_FLAGS = new Set(['--model', '-m'])
const VALUE_ARG_FLAGS = new Set([...CONFIG_ARG_FLAGS, ...MODEL_ARG_FLAGS, '-c', '--profile'])

type EnvLookup = (key: string) => string | undefined

class ModelCollector {
  private readonly byId = new Map<string, DiscoveredModel>()

  add(
    candidate:
      | ModelCandidate
      | { id: string | null | undefined; label?: string; description?: string }
      | string
      | null
      | undefined,
    source: DiscoveredModel['source'] = 'config'
  ) {
    const normalized = typeof candidate === 'string' ? { id: candidate } : (candidate ?? null)
    const id = normalized?.id?.trim()
    if (!normalized || !id) return
    const label = normalized.label?.trim()
    const description = normalized.description?.trim()
    const existing = this.byId.get(id)
    if (existing) {
      if (!existing.label && label && label !== id) existing.label = label
      if (!existing.description && description && description !== id) {
        existing.description = description
      }
      return
    }
    const entry: DiscoveredModel = { id, source }
    if (label && label !== id) entry.label = label
    if (description && description !== id) entry.description = description
    this.byId.set(id, entry)
  }

  list(): DiscoveredModel[] {
    return [...this.byId.values()]
  }
}

const makeEnvLookup = (presetEnv: Record<string, string>): EnvLookup => {
  return (key) => {
    const fromPreset = presetEnv[key]?.trim()
    if (fromPreset) return fromPreset
    const fromProcess = process.env[key]?.trim()
    return fromProcess || undefined
  }
}

const expandHome = (rawPath: string, home: string): string => {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2))
  return trimmed
}

const resolveFrom = (rawPath: string, baseDir: string, home: string): string => {
  const expanded = expandHome(rawPath, home)
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded)
}

const pushUnique = (list: string[], value: string | null | undefined) => {
  const trimmed = value?.trim()
  if (trimmed && !list.includes(trimmed)) list.push(trimmed)
}

const uniquePaths = (paths: Array<string | null | undefined>): string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const path of paths) {
    if (!path) continue
    const normalized = path.trim()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

const safeReadText = (path: string): string | null => {
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

const stripJsonComments = (input: string): string => {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? ''
    const next = input[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++
      i++
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

const safeReadJsonValue = (path: string): unknown => {
  const raw = safeReadText(path)
  if (!raw) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    try {
      return JSON.parse(stripJsonComments(raw)) as unknown
    } catch {
      return null
    }
  }
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const asNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const safeReadJson = (path: string): Record<string, unknown> | null =>
  asRecord(safeReadJsonValue(path))

const stripTomlComment = (line: string): string => {
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? ''
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') return line.slice(0, i)
  }
  return line
}

const splitTomlPath = (raw: string): string[] => {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  for (const ch of raw) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '.') {
      parts.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current.trim())
  return parts.filter(Boolean)
}

const tomlDelimiterDelta = (text: string): number => {
  let delta = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '{') delta++
    else if (ch === ']' || ch === '}') delta--
  }
  return delta
}

const splitTomlTopLevel = (input: string, separator: ',' | '='): string[] => {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? ''
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    if (ch === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

interface TomlTable {
  [key: string]: TomlValue
}

type TomlValue = string | TomlValue[] | TomlTable | null

const parseTomlValue = (raw: string): TomlValue => {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const value: unknown = JSON.parse(trimmed)
      return typeof value === 'string' ? value : trimmed.slice(1, -1)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1)
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1)
    const items: TomlValue[] = []
    for (const part of splitTomlTopLevel(inner, ',')) {
      if (!part.trim()) continue
      const parsed = parseTomlValue(part)
      if (parsed !== null) items.push(parsed)
    }
    return items
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1)
    const table: TomlTable = {}
    for (const part of splitTomlTopLevel(inner, ',')) {
      if (!part.trim()) continue
      const [rawKey, ...rest] = splitTomlTopLevel(part, '=')
      if (!rawKey || rest.length === 0) continue
      const keyPath = splitTomlPath(rawKey)
      const key = keyPath.at(-1)
      if (!key) continue
      table[key] = parseTomlValue(rest.join('='))
    }
    return table
  }
  return null
}

interface TomlEntry {
  section: string[]
  keyPath: string[]
  value: TomlValue
}

const parseTomlEntries = (raw: string): TomlEntry[] => {
  const entries: TomlEntry[] = []
  const lines = raw.split(/\r?\n/)
  let section: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = stripTomlComment(lines[i] ?? '').trim()
    if (!line) continue
    if (line.startsWith('[')) {
      const isArray = line.startsWith('[[')
      const closer = isArray ? ']]' : ']'
      if (line.endsWith(closer)) {
        section = splitTomlPath(line.slice(isArray ? 2 : 1, isArray ? -2 : -1))
      }
      continue
    }
    const [rawKey, ...rest] = splitTomlTopLevel(line, '=')
    if (!rawKey || rest.length === 0) continue
    const keyPath = splitTomlPath(rawKey)
    if (keyPath.length === 0) continue
    let rawValue = rest.join('=')
    let depth = tomlDelimiterDelta(rawValue)
    while (depth > 0 && i + 1 < lines.length) {
      i++
      const nextLine = stripTomlComment(lines[i] ?? '')
      rawValue += `\n${nextLine}`
      depth += tomlDelimiterDelta(nextLine)
    }
    entries.push({ section, keyPath, value: parseTomlValue(rawValue) })
  }
  return entries
}

const firstString = (record: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = asNonEmptyString(record[key])
    if (value) return value
  }
  return null
}

const conciseDescription = (value: unknown): string | undefined => {
  const text = asNonEmptyString(value)
  if (!text) return undefined
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim()
  if (!firstLine) return undefined
  return firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, 157).trimEnd()}...`
}

interface ExtractOptions {
  idKeys?: readonly string[]
  labelKeys?: readonly string[]
  mapValueAsId?: boolean
}

const DEFAULT_ID_KEYS = ['id', 'model', 'name', 'slug'] as const
const DEFAULT_LABEL_KEYS = ['label', 'display_name', 'displayName', 'name'] as const

const extractModelCandidate = (
  value: unknown,
  fallbackId?: string,
  options: ExtractOptions = {}
): ModelCandidate | null => {
  const idKeys = options.idKeys ?? DEFAULT_ID_KEYS
  const labelKeys = options.labelKeys ?? DEFAULT_LABEL_KEYS
  if (typeof value === 'string') {
    const str = value.trim()
    if (!str) return null
    if (fallbackId && !options.mapValueAsId) return { id: fallbackId, label: str }
    return { id: str }
  }
  const record = asRecord(value)
  if (!record || record.visibility === 'hidden') return null
  const id = firstString(record, idKeys) ?? fallbackId?.trim()
  if (!id) return null
  const label = firstString(record, labelKeys)
  const description =
    conciseDescription(record.description) ?? asNonEmptyString(record.provider) ?? undefined
  return {
    id,
    label: label && label !== id ? label : undefined,
    description: description && description !== id ? description : undefined,
  }
}

const collectFlexibleModels = (
  collector: ModelCollector,
  value: unknown,
  options: ExtractOptions = {}
): number => {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') {
    const candidate = extractModelCandidate(value, undefined, options)
    if (!candidate) return 0
    collector.add(candidate)
    return 1
  }
  if (Array.isArray(value)) {
    let count = 0
    for (const item of value) {
      const candidate = extractModelCandidate(item, undefined, options)
      if (candidate) {
        collector.add(candidate)
        count++
      }
    }
    return count
  }
  const record = asRecord(value)
  if (!record) return 0
  const idKeys = options.idKeys ?? DEFAULT_ID_KEYS
  if (idKeys.some((key) => typeof record[key] === 'string')) {
    const candidate = extractModelCandidate(record, undefined, options)
    if (!candidate) return 0
    collector.add(candidate)
    return 1
  }
  let count = 0
  for (const [key, item] of Object.entries(record)) {
    if (!key.trim()) continue
    if (typeof item === 'number' || typeof item === 'boolean') {
      collector.add({ id: key })
      count++
      continue
    }
    const candidate = extractModelCandidate(item, key, options)
    if (candidate) {
      collector.add(candidate)
      count++
    }
  }
  return count
}

const collectCatalogJson = (
  collector: ModelCollector,
  path: string,
  options: ExtractOptions = {}
) => {
  const parsed = safeReadJsonValue(path)
  if (!parsed) return
  if (Array.isArray(parsed)) {
    collectFlexibleModels(collector, parsed, options)
    return
  }
  const record = asRecord(parsed)
  if (!record) return
  if (record.models !== undefined) {
    collectFlexibleModels(collector, record.models, options)
    return
  }
  collectFlexibleModels(collector, record, options)
}

interface DiscoveryContext {
  home: string
  xdgConfig: string
  env: EnvLookup
  roots: string[]
  explicitFiles: string[]
  profile: string | null
  collector: ModelCollector
  setDefault: (id: string | null | undefined) => void
  hasDefault: () => boolean
}

const discoverCodex = (ctx: DiscoveryContext, defaultOnly = false) => {
  const { home, roots, explicitFiles, collector } = ctx
  const seenConfigs = new Set<string>()
  const seenCatalogs = new Set<string>()
  const parseCatalog = (path: string) => {
    if (seenCatalogs.has(path)) return
    seenCatalogs.add(path)
    collectCatalogJson(collector, path, {
      idKeys: ['slug', 'id', 'name', 'model'],
      labelKeys: ['display_name', 'label', 'displayName'],
    })
  }

  const parseConfig = (configPath: string) => {
    if (seenConfigs.has(configPath)) return
    seenConfigs.add(configPath)
    const raw = safeReadText(configPath)
    if (!raw) return
    const configDir = dirname(configPath)
    const referencedCatalogs: string[] = []
    const entries = parseTomlEntries(raw)
    let profileModel: string | null = null
    let rootModel: string | null = null
    for (const entry of entries) {
      const fullPath = [...entry.section, ...entry.keyPath]
      if (fullPath.length === 1 && fullPath[0] === 'model_catalog_json') {
        if (typeof entry.value === 'string' && entry.value.trim()) {
          pushUnique(referencedCatalogs, resolveFrom(entry.value, configDir, home))
        }
        continue
      }
      if (fullPath.length === 1 && fullPath[0] === 'model') {
        const model = asNonEmptyString(entry.value)
        if (model) {
          rootModel = model
          collector.add({ id: model })
        }
        continue
      }
      if (fullPath[0] === 'profiles' && fullPath.length >= 3 && fullPath.at(-1) === 'model') {
        const model = asNonEmptyString(entry.value)
        if (ctx.profile && fullPath[1] === ctx.profile && model) profileModel = model
        collector.add({ id: model })
        continue
      }
      if (fullPath[0] !== 'model_providers' || fullPath.length < 3) continue
      const rest = fullPath.slice(2)
      if (rest.length === 1 && (rest[0] === 'model' || rest[0] === 'default_model')) {
        collector.add({ id: asNonEmptyString(entry.value) })
        continue
      }
      if (rest[0] !== 'models') continue
      if (rest.length === 1) {
        collectFlexibleModels(collector, entry.value)
        continue
      }
      const modelId = rest[1]
      if (!modelId) continue
      collector.add({ id: modelId })
      if (rest.length === 2) {
        const table = asRecord(entry.value)
        if (table) {
          collector.add({
            id: modelId,
            label: firstString(table, ['label', 'display_name', 'name']) ?? undefined,
            description: conciseDescription(table.description),
          })
        }
        continue
      }
      if (rest.length === 3) {
        const field = rest[2]
        const text = asNonEmptyString(entry.value)
        if (!text) continue
        if (field === 'label' || field === 'display_name' || field === 'name') {
          collector.add({ id: modelId, label: text })
        } else if (field === 'description') {
          collector.add({ id: modelId, description: conciseDescription(text) })
        }
      }
    }

    ctx.setDefault(profileModel ?? rootModel)
    if (!defaultOnly) {
      for (const catalogPath of referencedCatalogs) parseCatalog(catalogPath)
    }
  }

  for (const explicitFile of explicitFiles) {
    if (ctx.hasDefault()) break
    parseConfig(explicitFile)
  }

  for (const root of roots) {
    if (ctx.hasDefault()) break
    for (const dir of uniquePaths([root, join(root, '.codex')])) {
      if (ctx.hasDefault()) break
      parseConfig(join(dir, 'config.toml'))
      if (!defaultOnly) {
        parseCatalog(join(dir, 'models_cache.json'))
        parseCatalog(join(dir, 'models-max-context.json'))
      }
    }
  }
}

const isClaudeModelEnvKey = (key: string): boolean =>
  CLAUDE_ENV_MODEL_KEYS.has(key) || /^ANTHROPIC_DEFAULT_.*_MODEL$/.test(key)

const discoverClaude = (ctx: DiscoveryContext): boolean => {
  const { roots, explicitFiles, collector } = ctx
  const settingsFiles = uniquePaths([
    ...explicitFiles,
    ...roots.flatMap((root) => [
      join(root, 'settings.json'),
      join(root, 'settings.local.json'),
      join(root, '.claude', 'settings.json'),
      join(root, '.claude', 'settings.local.json'),
    ]),
  ])
  let pickerOptionCount = 0
  let replaceBuiltInOptions = false

  for (const path of settingsFiles) {
    if (ctx.hasDefault()) break
    const settings = safeReadJson(path)
    if (!settings) continue
    const env = asRecord(settings.env)
    const model = extractModelCandidate(settings.model, undefined, {
      idKeys: ['name', 'id', 'model'],
    })
    const envModel = asNonEmptyString(env?.ANTHROPIC_MODEL)
    ctx.setDefault(model?.id ?? envModel)
    collector.add(model)
    collectFlexibleModels(collector, settings.availableModels)
    collectFlexibleModels(collector, settings.customModels)

    const picker = asRecord(settings.modelPicker)
    if (picker) {
      if (picker.replaceBuiltInOptions === true) replaceBuiltInOptions = true
      if (Array.isArray(picker.options)) {
        for (const option of picker.options) {
          const candidate = extractModelCandidate(option, undefined, {
            idKeys: ['model', 'id', 'name'],
            labelKeys: ['label', 'displayName', 'display_name'],
          })
          if (candidate) {
            collector.add(candidate)
            pickerOptionCount++
          }
        }
      }
    }

    if (env) {
      for (const [key, value] of Object.entries(env)) {
        if (isClaudeModelEnvKey(key)) collector.add({ id: asNonEmptyString(value) })
      }
    }
  }

  return replaceBuiltInOptions && pickerOptionCount > 0
}

const AGY_EXTRACT_OPTIONS: ExtractOptions = {
  idKeys: ['modelName', 'id', 'model', 'name', 'slug'],
  labelKeys: ['label', 'displayName', 'display_name', 'name'],
  mapValueAsId: true,
}

const discoverAgy = (ctx: DiscoveryContext) => {
  const { roots, explicitFiles, collector } = ctx
  const settingsFiles = uniquePaths([
    ...explicitFiles,
    ...roots.flatMap((root) => [
      join(root, '.gemini', 'antigravity-cli', 'settings.json'),
      join(root, '.gemini', 'antigravity', 'settings.json'),
      join(root, 'antigravity-cli', 'settings.json'),
      join(root, '.config', 'agy', 'settings.json'),
      join(root, 'agy', 'settings.json'),
      join(root, 'settings.json'),
    ]),
  ])

  for (const path of settingsFiles) {
    if (ctx.hasDefault()) break
    const settings = safeReadJson(path)
    if (!settings) continue
    const model = extractModelCandidate(settings.model, undefined, {
      idKeys: ['name', 'id', 'model', 'modelName'],
    })
    const selected = extractModelCandidate(settings.selectedModel ?? settings.defaultModel)
    ctx.setDefault(model?.id ?? selected?.id)
    collector.add(model)
    collector.add(selected)
    collectFlexibleModels(collector, settings.availableModels, AGY_EXTRACT_OPTIONS)
    collectFlexibleModels(collector, settings.models, AGY_EXTRACT_OPTIONS)
    collectFlexibleModels(collector, settings.customModels, AGY_EXTRACT_OPTIONS)
    const customConfig = asRecord(settings.customModelsConfig)
    if (customConfig) {
      collectFlexibleModels(collector, customConfig.customModels, AGY_EXTRACT_OPTIONS)
    }
    const env = asRecord(settings.env)
    collector.add({ id: asNonEmptyString(env?.GEMINI_MODEL) })
  }
}

const discoverKimi = (ctx: DiscoveryContext, defaultOnly = false) => {
  const { home, roots, explicitFiles, collector } = ctx
  const kimiDirs = uniquePaths(
    roots.flatMap((root) => [root, join(root, '.kimi-code'), join(root, '.kimi')])
  )
  const configFiles = uniquePaths([
    ...explicitFiles,
    ...kimiDirs.map((dir) => join(dir, 'config.toml')),
  ])

  const addKimiTomlModel = (key: string, fields: Record<string, unknown>) => {
    const label = firstString(fields, ['display_name', 'label', 'name'])
    const description =
      conciseDescription(fields.description) ?? asNonEmptyString(fields.provider) ?? undefined
    collector.add({ id: key, label: label ?? undefined, description })
  }

  for (const configPath of configFiles) {
    if (ctx.hasDefault()) break
    const raw = safeReadText(configPath)
    if (!raw) continue

    for (const entry of parseTomlEntries(raw)) {
      if (entry.section.length === 0 && entry.keyPath[0] === 'default_model') {
        const model = asNonEmptyString(entry.value)
        if (model) {
          ctx.setDefault(model)
          collector.add({ id: model })
        }
        continue
      }
      if (entry.section[0] === 'models' && entry.section.length >= 2) {
        const key = entry.section[1]
        if (!key) continue
        collector.add({ id: key })
        const subPath = [...entry.section.slice(2), ...entry.keyPath]
        const fieldName = subPath[0]
        if (subPath.length === 1 && fieldName) addKimiTomlModel(key, { [fieldName]: entry.value })
        continue
      }
      if (entry.section.length === 1 && entry.section[0] === 'models' && entry.keyPath[0]) {
        const key = entry.keyPath[0]
        collector.add({ id: key })
        if (entry.keyPath.length === 1) {
          const table = asRecord(entry.value)
          if (table) addKimiTomlModel(key, table)
        } else {
          const fieldName = entry.keyPath[1]
          if (fieldName) addKimiTomlModel(key, { [fieldName]: entry.value })
        }
        continue
      }
      if (
        entry.section.length === 0 &&
        entry.keyPath[0] === 'models' &&
        entry.keyPath.length >= 2 &&
        entry.keyPath[1]
      ) {
        const key = entry.keyPath[1]
        collector.add({ id: key })
        const fieldName = entry.keyPath[2]
        if (entry.keyPath.length >= 3 && fieldName)
          addKimiTomlModel(key, { [fieldName]: entry.value })
      }
    }
  }

  if (defaultOnly) return

  for (const dir of kimiDirs) {
    collectCatalogJson(collector, join(dir, 'models.json'))
  }

  for (const dir of kimiDirs) {
    const bootstrapPath = join(dir, 'kimi-bootstrap.json')
    const bootstrap = safeReadJson(bootstrapPath)
    const workConfigPath = asNonEmptyString(bootstrap?.workConfigPath)
    if (!workConfigPath) continue
    const resolvedWorkConfig = resolveFrom(workConfigPath, dirname(bootstrapPath), home)
    const workConfig = safeReadJson(resolvedWorkConfig)
    if (!workConfig) continue
    const modelSection = asRecord(workConfig.model)
    if (modelSection?.models !== undefined) {
      collectFlexibleModels(
        collector,
        modelSection.models,
        Array.isArray(modelSection.models) ? {} : { idKeys: [] }
      )
    }
    if (workConfig.models !== undefined) {
      collectFlexibleModels(
        collector,
        workConfig.models,
        Array.isArray(workConfig.models) ? {} : { idKeys: [] }
      )
    }
    collector.add({ id: asNonEmptyString(workConfig.default_model) })
  }
}

const discoverGemini = (ctx: DiscoveryContext) => {
  const { roots, explicitFiles, collector } = ctx
  const settingsFiles = uniquePaths([
    ...explicitFiles,
    ...roots.flatMap((root) => [
      join(root, 'settings.json'),
      join(root, '.gemini', 'settings.json'),
      join(root, '.gemini', 'config', 'settings.json'),
    ]),
  ])

  for (const path of settingsFiles) {
    if (ctx.hasDefault()) break
    const settings = safeReadJson(path)
    if (!settings) continue
    const model = extractModelCandidate(settings.model, undefined, {
      idKeys: ['name', 'id', 'model'],
    })
    const selected = extractModelCandidate(settings.selectedModel)
    const fallback = extractModelCandidate(settings.defaultModel)
    ctx.setDefault(model?.id ?? selected?.id ?? fallback?.id)
    collector.add(model)
    collector.add(selected)
    collector.add(fallback)
    collectFlexibleModels(collector, settings.availableModels)
    collectFlexibleModels(collector, settings.customModels)
    collectFlexibleModels(collector, settings.models)
    const env = asRecord(settings.env)
    collector.add({ id: asNonEmptyString(env?.GEMINI_MODEL) })
  }
}

const withProviderPrefix = (providerId: string, modelId: string): string =>
  modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`

const discoverOpencode = (ctx: DiscoveryContext) => {
  const { home, roots, explicitFiles, collector, env } = ctx
  const explicitOpencode = env('OPENCODE_CONFIG')
  const settingsFiles = uniquePaths([
    ...(explicitOpencode ? [resolveFrom(explicitOpencode, process.cwd(), home)] : []),
    ...explicitFiles,
    ...roots.flatMap((root) => [
      join(root, 'opencode.json'),
      join(root, 'opencode.jsonc'),
      join(root, 'config.json'),
      join(root, 'opencode', 'opencode.json'),
      join(root, 'opencode', 'opencode.jsonc'),
      join(root, 'opencode', 'config.json'),
      join(root, '.config', 'opencode', 'opencode.json'),
      join(root, '.config', 'opencode', 'opencode.jsonc'),
      join(root, '.config', 'opencode', 'config.json'),
      join(root, '.opencode', 'opencode.json'),
      join(root, '.opencode', 'config.json'),
    ]),
  ])

  for (const path of settingsFiles) {
    if (ctx.hasDefault()) break
    const settings = safeReadJson(path)
    if (!settings) continue
    const model = extractModelCandidate(settings.model)
    ctx.setDefault(model?.id)
    collector.add(model)
    collector.add(extractModelCandidate(settings.small_model))
    const providers = asRecord(settings.provider)
    if (!providers) continue
    for (const [providerId, rawProvider] of Object.entries(providers)) {
      const provider = asRecord(rawProvider)
      if (!provider || !providerId.trim()) continue
      const models = provider.models
      if (Array.isArray(models)) {
        for (const item of models) {
          const candidate = extractModelCandidate(item)
          if (!candidate) continue
          collector.add({ ...candidate, id: withProviderPrefix(providerId, candidate.id) })
        }
        continue
      }
      const modelMap = asRecord(models)
      if (!modelMap) continue
      for (const [modelId, item] of Object.entries(modelMap)) {
        if (!modelId.trim()) continue
        if (typeof item === 'string') {
          collector.add({ id: withProviderPrefix(providerId, modelId), label: item.trim() })
          continue
        }
        const record = asRecord(item)
        const nestedId = record ? firstString(record, ['id', 'model']) : null
        const label = record ? firstString(record, ['name', 'label', 'display_name']) : null
        collector.add({
          id: withProviderPrefix(providerId, nestedId ?? modelId),
          label: label ?? undefined,
          description: conciseDescription(record?.description),
        })
      }
    }
  }
}

const collectQwenProviderModels = (collector: ModelCollector, value: unknown) => {
  if (Array.isArray(value)) {
    for (const item of value) collectQwenProviderModels(collector, item)
    return
  }
  const record = asRecord(value)
  if (!record) return
  if (record.models !== undefined) {
    collectFlexibleModels(collector, record.models, {
      idKeys: ['id', 'model', 'name'],
      labelKeys: ['label', 'name', 'display_name'],
    })
    return
  }
  const direct = extractModelCandidate(record, undefined, {
    idKeys: ['id', 'model'],
    labelKeys: ['label', 'name', 'display_name'],
  })
  if (direct) {
    collector.add(direct)
    return
  }
  for (const [key, item] of Object.entries(record)) {
    if (Array.isArray(item)) {
      collectQwenProviderModels(collector, item)
      continue
    }
    const nested = asRecord(item)
    if (!nested) continue
    if (nested.models !== undefined) {
      collectQwenProviderModels(collector, nested)
      continue
    }
    const candidate = extractModelCandidate(nested, key, {
      idKeys: ['id', 'model'],
      labelKeys: ['label', 'name', 'display_name'],
    })
    if (candidate) collector.add(candidate)
  }
}

const discoverQwen = (ctx: DiscoveryContext) => {
  const { roots, explicitFiles, collector } = ctx
  const settingsFiles = uniquePaths([
    ...explicitFiles,
    ...roots.flatMap((root) => [join(root, 'settings.json'), join(root, '.qwen', 'settings.json')]),
  ])

  for (const path of settingsFiles) {
    if (ctx.hasDefault()) break
    const settings = safeReadJson(path)
    if (!settings) continue
    const model = extractModelCandidate(settings.model, undefined, {
      idKeys: ['name', 'id', 'model'],
    })
    const selected = extractModelCandidate(settings.selectedModel ?? settings.defaultModel)
    ctx.setDefault(model?.id ?? selected?.id)
    collector.add(model)
    collector.add(selected)
    collectQwenProviderModels(collector, settings.modelProviders)
    collectFlexibleModels(collector, settings.customModels)
    collectFlexibleModels(collector, settings.availableModels)
    collectFlexibleModels(collector, settings.models)
    const env = asRecord(settings.env)
    collector.add({ id: asNonEmptyString(env?.QWEN_MODEL) })
    collector.add({ id: asNonEmptyString(env?.OPENAI_MODEL) })
  }
}

interface ParsedPresetArgs {
  configPaths: Array<{ path: string; isDir: boolean }>
  model: string | null
  profile: string | null
  subcommand: string | null
}

const parsePresetArgs = (args: string[]): ParsedPresetArgs => {
  const configPaths: Array<{ path: string; isDir: boolean }> = []
  let model: string | null = null
  let profile: string | null = null
  let subcommand: string | null = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (!arg) continue
    if (arg === '--') {
      const next = args.slice(i + 1).find((a) => a && !a.startsWith('-'))
      if (!subcommand && next) subcommand = next
      break
    }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      const flag = eq === -1 ? arg : arg.slice(0, eq)
      if (VALUE_ARG_FLAGS.has(flag)) {
        const value = eq === -1 ? args[++i] : arg.slice(eq + 1)
        const trimmed = value?.trim()
        if (!trimmed) continue
        if (CONFIG_ARG_FLAGS.has(flag) || flag === '-c') {
          configPaths.push({ path: trimmed, isDir: flag === '--config-dir' })
        } else if (MODEL_ARG_FLAGS.has(flag) && !model) {
          model = trimmed
        } else if (flag === '--profile' && !profile) {
          profile = trimmed
        }
      }
      continue
    }
    if (!subcommand) subcommand = arg
  }
  return { configPaths, model, profile, subcommand }
}

const looksLikeConfigFile = (path: string): boolean => /\.(?:toml|json|jsonc|yaml|yml)$/i.test(path)

const buildDiscoveryContext = (
  preset: CommandPreset,
  brand: string,
  collector: ModelCollector,
  setDefault: (id: string | null | undefined) => void,
  hasDefault: () => boolean
): { ctx: DiscoveryContext; cliModel: string | null } => {
  const presetEnv = preset.env ?? {}
  const env = makeEnvLookup(presetEnv)
  const home = resolveFrom(env('HOME') ?? env('USERPROFILE') ?? homedir(), process.cwd(), homedir())
  const xdgConfig = resolveFrom(env('XDG_CONFIG_HOME') ?? join(home, '.config'), home, home)
  const parsedArgs = parsePresetArgs(preset.args ?? [])

  const roots: string[] = []
  const explicitFiles: string[] = []
  for (const { path: rawPath, isDir } of parsedArgs.configPaths) {
    const full = resolveFrom(rawPath, process.cwd(), home)
    if (!isDir && (looksLikeConfigFile(full) || !isDirectory(full))) {
      pushUnique(explicitFiles, full)
      pushUnique(roots, dirname(full))
    } else {
      pushUnique(roots, full)
    }
  }

  const opencodeConfig = env('OPENCODE_CONFIG')
  if (opencodeConfig) {
    pushUnique(roots, dirname(resolveFrom(opencodeConfig, process.cwd(), home)))
  }
  for (const key of EXPLICIT_DIR_ENV_KEYS) {
    const value = env(key)
    if (value) pushUnique(roots, resolveFrom(value, home, home))
  }

  const wrapperName = basename(preset.command ?? '').replace(/\.[^.]+$/, '')
  if (SIMPLE_NAME_RE.test(wrapperName) && wrapperName !== brand) {
    const targets = uniquePaths([
      ...(parsedArgs.subcommand && SIMPLE_NAME_RE.test(parsedArgs.subcommand)
        ? [parsedArgs.subcommand]
        : []),
      brand,
    ])
    for (const target of targets) {
      pushUnique(roots, join(home, `.${wrapperName}`, 'harnesses', target, 'home'))
      pushUnique(roots, join(home, `.${wrapperName}`, 'harnesses', target))
      pushUnique(roots, join(home, `.${wrapperName}`, target, 'home'))
      pushUnique(roots, join(home, `.${wrapperName}`, target))
      pushUnique(roots, join(xdgConfig, wrapperName, target))
    }
  }

  const processOpencodeConfig = process.env.OPENCODE_CONFIG?.trim()
  if (processOpencodeConfig) {
    pushUnique(roots, dirname(resolveFrom(processOpencodeConfig, process.cwd(), home)))
  }
  for (const key of EXPLICIT_DIR_ENV_KEYS) {
    const value = process.env[key]?.trim()
    if (value) pushUnique(roots, resolveFrom(value, home, home))
  }
  pushUnique(roots, home)
  pushUnique(roots, xdgConfig)

  return {
    ctx: {
      home,
      xdgConfig,
      env,
      roots: uniquePaths(roots),
      explicitFiles: uniquePaths(explicitFiles),
      profile: parsedArgs.profile,
      collector,
      setDefault,
      hasDefault,
    },
    cliModel: parsedArgs.model,
  }
}

export const discoverPresetModels = (
  preset: CommandPreset,
  options: DiscoverPresetModelsOptions = {}
): PresetModelsResult => {
  const rootId = preset.base_preset_id ?? preset.id
  const brand = PUBLIC_CLI_CAPABILITIES[rootId]?.brand ?? rootId
  const collector = new ModelCollector()
  let configDefault: string | null = null
  const setDefault = (id: string | null | undefined) => {
    if (!configDefault && id?.trim()) configDefault = id.trim()
  }

  const defaultOnly = options.defaultOnly === true
  const hasDefault = () => defaultOnly && configDefault !== null
  const { ctx, cliModel } = buildDiscoveryContext(preset, brand, collector, setDefault, hasDefault)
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

  const presetEnv = preset.env ?? {}
  let envDefault: string | null = null
  for (const key of GENERIC_MODEL_ENV_KEYS) {
    const value = ctx.env(key)
    if (!value) continue
    const presetValue = presetEnv[key]?.trim()
    if (!envDefault && presetValue) envDefault = presetValue
    collector.add({ id: value })
  }
  for (const key of GENERIC_MODEL_LIST_ENV_KEYS) {
    const value = ctx.env(key)
    if (!value) continue
    for (const item of value.split(/[,\r\n]+/)) {
      collector.add({ id: item })
    }
  }
  collector.add({ id: cliModel })

  for (const recent of options.recentModels ?? []) {
    collector.add({ id: recent }, 'recent')
  }

  if (!suppressBuiltins && !defaultOnly) {
    for (const builtin of BUILTIN_MODELS[brand] ?? []) {
      collector.add({ id: builtin }, 'builtin')
    }
  }

  return {
    models: collector.list(),
    default_model: cliModel ?? envDefault ?? configDefault,
  }
}

const BRAND_MODEL_ENV_KEYS: Record<string, readonly string[]> = {
  claude: ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL'],
  codex: ['CODEX_MODEL', 'OPENAI_MODEL'],
  gemini: ['GEMINI_MODEL'],
  qwen: ['QWEN_MODEL', 'OPENAI_MODEL'],
  kimi: ['KIMI_MODEL'],
  opencode: ['OPENCODE_MODEL'],
  agy: ['GEMINI_MODEL', 'ANTIGRAVITY_MODEL'],
}

// Only forward config-location variables from the inherited process env; model env vars are
// matched per-brand above so a generic shell `MODEL=...` never leaks into unrelated CLIs.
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
