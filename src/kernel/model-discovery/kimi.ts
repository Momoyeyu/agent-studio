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
  resolveFrom,
  safeReadJson,
  safeReadText,
  uniquePaths,
} from './shared.ts'
import { parseTomlEntries, type TomlEntry } from './toml.ts'

const addKimiTomlModel = (
  collector: ModelCollector,
  key: string,
  fields: Record<string, unknown>
) => {
  const label = firstString(fields, ['display_name', 'label', 'name'])
  const description =
    conciseDescription(fields.description) ?? asNonEmptyString(fields.provider) ?? undefined
  collector.add({ id: key, label: label ?? undefined, description })
}

const applyKimiModelSection = (
  collector: ModelCollector,
  section: string[],
  keyPath: string[],
  value: unknown
) => {
  const key = section[1]
  if (!key) return
  collector.add({ id: key })
  const subPath = [...section.slice(2), ...keyPath]
  const fieldName = subPath[0]
  if (subPath.length === 1 && fieldName) addKimiTomlModel(collector, key, { [fieldName]: value })
}

const applyKimiModelsKey = (collector: ModelCollector, keyPath: string[], value: unknown) => {
  const key = keyPath[0]
  if (!key) return
  collector.add({ id: key })
  if (keyPath.length === 1) {
    const table = asRecord(value)
    if (table) addKimiTomlModel(collector, key, table)
    return
  }
  const fieldName = keyPath[1]
  if (fieldName) addKimiTomlModel(collector, key, { [fieldName]: value })
}

const applyKimiTomlEntry = (entry: TomlEntry, ctx: DiscoveryContext) => {
  const { section, keyPath, value } = entry
  const { collector } = ctx
  if (section.length === 0 && keyPath[0] === 'default_model') {
    const model = asNonEmptyString(value)
    if (model) {
      ctx.setDefault(model)
      collector.add({ id: model })
    }
    return
  }
  if (section[0] === 'models' && section.length >= 2) {
    applyKimiModelSection(collector, section, keyPath, value)
    return
  }
  if (section.length === 1 && section[0] === 'models' && keyPath[0]) {
    applyKimiModelsKey(collector, keyPath, value)
    return
  }
  if (section.length === 0 && keyPath[0] === 'models' && keyPath.length >= 2 && keyPath[1]) {
    const key = keyPath[1]
    collector.add({ id: key })
    const fieldName = keyPath[2]
    if (keyPath.length >= 3 && fieldName) addKimiTomlModel(collector, key, { [fieldName]: value })
  }
}

const collectKimiWorkConfig = (dir: string, home: string, collector: ModelCollector) => {
  const bootstrapPath = join(dir, 'kimi-bootstrap.json')
  const bootstrap = safeReadJson(bootstrapPath)
  const workConfigPath = asNonEmptyString(bootstrap?.workConfigPath)
  if (!workConfigPath) return
  const workConfig = safeReadJson(resolveFrom(workConfigPath, dirname(bootstrapPath), home))
  if (!workConfig) return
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

export const discoverKimi = (ctx: DiscoveryContext, defaultOnly = false) => {
  const { home, roots, explicitFiles, collector } = ctx
  const kimiDirs = uniquePaths(
    roots.flatMap((root) => [root, join(root, '.kimi-code'), join(root, '.kimi')])
  )
  const configFiles = uniquePaths([
    ...explicitFiles,
    ...kimiDirs.map((dir) => join(dir, 'config.toml')),
  ])

  for (const configPath of configFiles) {
    if (ctx.hasDefault()) break
    const raw = safeReadText(configPath)
    if (!raw) continue
    for (const entry of parseTomlEntries(raw)) applyKimiTomlEntry(entry, ctx)
  }

  if (defaultOnly) return
  for (const dir of kimiDirs) collectCatalogJson(collector, join(dir, 'models.json'))
  for (const dir of kimiDirs) collectKimiWorkConfig(dir, home, collector)
}
