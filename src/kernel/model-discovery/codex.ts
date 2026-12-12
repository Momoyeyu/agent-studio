import { dirname, join } from 'node:path'
import type { DiscoveryContext } from './context.ts'
import {
  asNonEmptyString,
  asRecord,
  collectCatalogJson,
  collectFlexibleModels,
  conciseDescription,
  firstString,
  type ModelCollector,
  pushUnique,
  resolveFrom,
  safeReadText,
  uniquePaths,
} from './shared.ts'
import { parseTomlEntries, type TomlEntry, type TomlValue } from './toml.ts'

const collectProviderModelEntry = (
  modelId: string,
  fields: string[],
  value: TomlValue,
  collector: ModelCollector
) => {
  collector.add({ id: modelId })
  if (fields.length === 0) {
    const table = asRecord(value)
    if (table) {
      collector.add({
        id: modelId,
        label: firstString(table, ['label', 'display_name', 'name']) ?? undefined,
        description: conciseDescription(table.description),
      })
    }
    return
  }
  if (fields.length !== 1) return
  const field = fields[0]
  const text = asNonEmptyString(value)
  if (!text) return
  if (field === 'label' || field === 'display_name' || field === 'name') {
    collector.add({ id: modelId, label: text })
  } else if (field === 'description') {
    collector.add({ id: modelId, description: conciseDescription(text) })
  }
}

const collectProviderEntries = (rest: string[], value: TomlValue, collector: ModelCollector) => {
  if (rest.length === 1 && (rest[0] === 'model' || rest[0] === 'default_model')) {
    collector.add({ id: asNonEmptyString(value) })
    return
  }
  if (rest[0] !== 'models') return
  if (rest.length === 1) {
    collectFlexibleModels(collector, value)
    return
  }
  const modelId = rest[1]
  if (modelId && rest.length <= 3) {
    collectProviderModelEntry(modelId, rest.slice(2), value, collector)
  }
}

interface CodexConfigState {
  profile: string | null
  configDir: string
  home: string
  collector: ModelCollector
  referencedCatalogs: string[]
  rootModel: string | null
  profileModel: string | null
}

const applyCodexEntry = (entry: TomlEntry, state: CodexConfigState) => {
  const fullPath = [...entry.section, ...entry.keyPath]
  if (fullPath.length === 1 && fullPath[0] === 'model_catalog_json') {
    if (typeof entry.value === 'string' && entry.value.trim()) {
      pushUnique(state.referencedCatalogs, resolveFrom(entry.value, state.configDir, state.home))
    }
    return
  }
  if (fullPath.length === 1 && fullPath[0] === 'model') {
    const model = asNonEmptyString(entry.value)
    if (model) {
      state.rootModel = model
      state.collector.add({ id: model })
    }
    return
  }
  if (fullPath[0] === 'profiles' && fullPath.length >= 3 && fullPath.at(-1) === 'model') {
    const model = asNonEmptyString(entry.value)
    if (state.profile && fullPath[1] === state.profile && model) state.profileModel = model
    state.collector.add({ id: model })
    return
  }
  if (fullPath[0] === 'model_providers' && fullPath.length >= 3) {
    collectProviderEntries(fullPath.slice(2), entry.value, state.collector)
  }
}

export const discoverCodex = (ctx: DiscoveryContext, defaultOnly = false) => {
  const { home, roots, explicitFiles, profile, collector } = ctx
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
    const state: CodexConfigState = {
      profile,
      configDir: dirname(configPath),
      home,
      collector,
      referencedCatalogs: [],
      rootModel: null,
      profileModel: null,
    }
    for (const entry of parseTomlEntries(raw)) applyCodexEntry(entry, state)

    ctx.setDefault(state.profileModel ?? state.rootModel)
    if (!defaultOnly) {
      for (const catalogPath of state.referencedCatalogs) parseCatalog(catalogPath)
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
