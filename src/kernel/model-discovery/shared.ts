import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { DiscoveredModel } from '../../shared/types.ts'

export const BUILTIN_MODELS: Record<string, string[]> = {
  codex: ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5-codex', 'o3'],
  claude: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'opus', 'sonnet', 'haiku'],
  gemini: ['gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  kimi: ['kimi-for-coding', 'kimi-k2-thinking', 'kimi-k2-turbo-preview'],
  agy: ['gemini-3-pro-high', 'gemini-3-flash', 'claude-sonnet-4-5'],
  qwen: ['qwen3-coder-plus', 'qwen3-coder-flash'],
}

export const EXPLICIT_DIR_ENV_KEYS = [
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

export const GENERIC_MODEL_ENV_KEYS = [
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

export const GENERIC_MODEL_LIST_ENV_KEYS = ['CUSTOM_MODELS', 'AGENT_STUDIO_MODELS'] as const

export const CLAUDE_ENV_MODEL_KEYS = new Set([
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_AUTO_MODE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
])

export const SIMPLE_NAME_RE = /^[a-zA-Z0-9_-]+$/

export type EnvLookup = (key: string) => string | undefined

export interface ModelCandidate {
  id: string
  label?: string
  description?: string
}

export class ModelCollector {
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

export const makeEnvLookup = (presetEnv: Record<string, string>): EnvLookup => {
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

export const resolveFrom = (rawPath: string, baseDir: string, home: string): string => {
  const expanded = expandHome(rawPath, home)
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded)
}

export const pushUnique = (list: string[], value: string | null | undefined) => {
  const trimmed = value?.trim()
  if (trimmed && !list.includes(trimmed)) list.push(trimmed)
}

export const uniquePaths = (paths: Array<string | null | undefined>): string[] => {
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

export const safeReadText = (path: string): string | null => {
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
    const next = input[i + 1] ?? ''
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

export const safeReadJsonValue = (path: string): unknown => {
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

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

export const asNonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null

export const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export const safeReadJson = (path: string): Record<string, unknown> | null =>
  asRecord(safeReadJsonValue(path))

export const firstString = (
  record: Record<string, unknown>,
  keys: readonly string[]
): string | null => {
  for (const key of keys) {
    const value = asNonEmptyString(record[key])
    if (value) return value
  }
  return null
}

export const conciseDescription = (value: unknown): string | undefined => {
  const text = asNonEmptyString(value)
  if (!text) return undefined
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim()
  if (!firstLine) return undefined
  return firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, 157).trimEnd()}...`
}

export interface ExtractOptions {
  idKeys?: readonly string[]
  labelKeys?: readonly string[]
  mapValueAsId?: boolean
}

const DEFAULT_ID_KEYS = ['id', 'model', 'name', 'slug'] as const
const DEFAULT_LABEL_KEYS = ['label', 'display_name', 'displayName', 'name'] as const

export const extractModelCandidate = (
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

export const collectFlexibleModels = (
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

export const collectCatalogJson = (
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
