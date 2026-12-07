import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { CommandPreset, DiscoveredModel, PresetModelsResult } from '../shared/types.ts'

const BUILTIN_MODELS: Record<string, string[]> = {
  codex: ['gpt-5.3-codex', 'gpt-5.2-codex', 'gpt-5-codex', 'o3'],
  claude: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'opus', 'sonnet', 'haiku'],
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  qwen: ['qwen3-coder-plus'],
}

const GENERIC_MODEL_ENV_KEYS = ['OPENAI_MODEL', 'ANTHROPIC_MODEL', 'MODEL'] as const

const resolveHome = (): string =>
  process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir()

const resolveConfigDir = (home: string): string =>
  process.env.XDG_CONFIG_HOME?.trim() || join(home, '.config')

const safeReadText = (path: string): string | null => {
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

const safeReadJson = (path: string): Record<string, unknown> | null => {
  const raw = safeReadText(path)
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(raw))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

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

const parseTomlValue = (raw: string): string | string[] | null => {
  const trimmed = raw.trim()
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
    const items: string[] = []
    let current = ''
    let quote: '"' | "'" | null = null
    let escaped = false
    const flush = () => {
      const parsed = parseTomlValue(current)
      if (typeof parsed === 'string' && parsed.trim()) items.push(parsed.trim())
      current = ''
    }
    for (const ch of inner) {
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
      if (ch === ',') {
        flush()
        continue
      }
      current += ch
    }
    flush()
    return items
  }
  return null
}

interface TomlEntry {
  section: string[]
  keyPath: string[]
  value: string | string[] | null
}

const parseTomlEntries = (raw: string): TomlEntry[] => {
  const entries: TomlEntry[] = []
  let section: string[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue
    if (line.startsWith('[')) {
      const isArray = line.startsWith('[[')
      const closer = isArray ? ']]' : ']'
      if (line.endsWith(closer)) {
        section = splitTomlPath(line.slice(isArray ? 2 : 1, isArray ? -2 : -1))
      }
      continue
    }
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const keyPath = splitTomlPath(line.slice(0, eq))
    if (keyPath.length === 0) continue
    entries.push({ section, keyPath, value: parseTomlValue(line.slice(eq + 1)) })
  }
  return entries
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const asModelString = (value: unknown): string | null => {
  if (typeof value === 'string') return value.trim() || null
  const record = asRecord(value)
  if (record) {
    for (const key of ['name', 'id', 'model']) {
      const nested = record[key]
      if (typeof nested === 'string' && nested.trim()) return nested.trim()
    }
  }
  return null
}

const pushUnique = (list: string[], value: string | null | undefined) => {
  const trimmed = value?.trim()
  if (trimmed && !list.includes(trimmed)) list.push(trimmed)
}

const discoverKimi = (home: string, configModels: string[]): string | null => {
  const base = process.env.KIMI_CODE_HOME?.trim() || join(home, '.kimi-code')
  const raw = safeReadText(join(base, 'config.toml'))
  if (!raw) return null
  let defaultModel: string | null = null
  for (const entry of parseTomlEntries(raw)) {
    if (entry.section.length === 0 && entry.keyPath[0] === 'default_model') {
      if (typeof entry.value === 'string' && entry.value.trim()) {
        defaultModel = entry.value.trim()
        pushUnique(configModels, defaultModel)
      }
      continue
    }
    const path =
      entry.section[0] === 'models'
        ? [...entry.section.slice(1), ...entry.keyPath]
        : entry.section.length === 0 && entry.keyPath[0] === 'models'
          ? entry.keyPath.slice(1)
          : null
    if (path && path.length > 0) pushUnique(configModels, path[0])
  }
  return defaultModel
}

const discoverCodex = (home: string, configModels: string[]): string | null => {
  const base = process.env.CODEX_HOME?.trim() || join(home, '.codex')
  const raw = safeReadText(join(base, 'config.toml'))
  let defaultModel: string | null = null
  if (raw) {
    for (const entry of parseTomlEntries(raw)) {
      const fullPath = [...entry.section, ...entry.keyPath]
      if (entry.section.length === 0 && entry.keyPath[0] === 'model') {
        if (typeof entry.value === 'string' && entry.value.trim()) {
          defaultModel = entry.value.trim()
          pushUnique(configModels, defaultModel)
        }
        continue
      }
      if (fullPath[0] === 'profiles' && fullPath.at(-1) === 'model') {
        if (typeof entry.value === 'string') pushUnique(configModels, entry.value)
        continue
      }
      if (entry.section[0] === 'model_providers') {
        if (entry.keyPath[0] === 'model' || entry.keyPath[0] === 'default_model') {
          if (typeof entry.value === 'string') pushUnique(configModels, entry.value)
        } else if (entry.keyPath[0] === 'models') {
          if (entry.keyPath.length === 1 && Array.isArray(entry.value)) {
            for (const item of entry.value) pushUnique(configModels, item)
          } else if (entry.keyPath.length >= 2) {
            pushUnique(configModels, entry.keyPath[1])
          }
        } else if (entry.section[2] === 'models' && entry.section[3]) {
          pushUnique(configModels, entry.section[3])
        }
      }
    }
  }
  return defaultModel
}

const discoverClaude = (home: string, configModels: string[]): string | null => {
  const settings = safeReadJson(join(home, '.claude', 'settings.json'))
  if (!settings) return null
  const env = asRecord(settings.env)
  const model = asModelString(settings.model) ?? asModelString(env?.ANTHROPIC_MODEL)
  pushUnique(configModels, model)
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (key === 'ANTHROPIC_MODEL' || /^ANTHROPIC_DEFAULT_.*_MODEL$/.test(key)) {
        pushUnique(configModels, asModelString(value))
      }
    }
  }
  return model
}

const discoverJsonModelSettings = (paths: string[], configModels: string[]): string | null => {
  let defaultModel: string | null = null
  for (const path of paths) {
    const settings = safeReadJson(path)
    if (!settings) continue
    const model = asModelString(settings.model)
    const selected = asModelString(settings.selectedModel ?? settings.defaultModel)
    pushUnique(configModels, model)
    pushUnique(configModels, selected)
    if (!defaultModel) defaultModel = model ?? selected
  }
  return defaultModel
}

const discoverOpencode = (home: string, configModels: string[]): string | null => {
  const settings = safeReadJson(join(resolveConfigDir(home), 'opencode', 'opencode.json'))
  if (!settings) return null
  const model = asModelString(settings.model)
  pushUnique(configModels, model)
  pushUnique(configModels, asModelString(settings.small_model))
  const providers = asRecord(settings.provider)
  if (providers) {
    for (const [providerId, rawProvider] of Object.entries(providers)) {
      const provider = asRecord(rawProvider)
      if (!provider) continue
      const models = asRecord(provider.models)
      if (models) {
        for (const modelId of Object.keys(models)) {
          if (!modelId.trim()) continue
          pushUnique(
            configModels,
            modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`
          )
        }
      }
      if (Array.isArray(provider.models)) {
        for (const item of provider.models) {
          const modelId = asModelString(item)
          if (!modelId) continue
          pushUnique(
            configModels,
            modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`
          )
        }
      }
    }
  }
  return model
}

export const discoverPresetModels = (preset: CommandPreset): PresetModelsResult => {
  const home = resolveHome()
  const rootId = preset.base_preset_id ?? preset.id
  const brand = PUBLIC_CLI_CAPABILITIES[rootId]?.brand ?? rootId
  const configModels: string[] = []
  let defaultModel: string | null = null

  switch (brand) {
    case 'kimi':
      defaultModel = discoverKimi(home, configModels)
      break
    case 'codex':
      defaultModel = discoverCodex(home, configModels)
      break
    case 'claude':
      defaultModel = discoverClaude(home, configModels)
      break
    case 'gemini':
      defaultModel = discoverJsonModelSettings(
        [join(home, '.gemini', 'settings.json')],
        configModels
      )
      break
    case 'agy':
      defaultModel = discoverJsonModelSettings(
        [
          join(home, '.gemini', 'antigravity', 'settings.json'),
          join(resolveConfigDir(home), 'agy', 'settings.json'),
        ],
        configModels
      )
      break
    case 'opencode':
      defaultModel = discoverOpencode(home, configModels)
      break
    case 'qwen':
      defaultModel = discoverJsonModelSettings([join(home, '.qwen', 'settings.json')], configModels)
      break
  }

  let envDefault: string | null = null
  for (const key of GENERIC_MODEL_ENV_KEYS) {
    const value = preset.env?.[key]?.trim()
    if (!value) continue
    if (!envDefault) envDefault = value
    pushUnique(configModels, value)
  }
  if (envDefault) defaultModel = envDefault

  const models: DiscoveredModel[] = configModels.map((id) => ({ id, source: 'config' }))
  for (const builtin of BUILTIN_MODELS[brand] ?? []) {
    if (!configModels.includes(builtin)) {
      models.push({ id: builtin, source: 'builtin' })
    }
  }

  return { models, default_model: defaultModel }
}
