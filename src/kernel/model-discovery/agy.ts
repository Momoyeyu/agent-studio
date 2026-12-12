import { join } from 'node:path'
import type { DiscoveryContext } from './context.ts'
import {
  asNonEmptyString,
  asRecord,
  collectFlexibleModels,
  type ExtractOptions,
  extractModelCandidate,
  safeReadJson,
  uniquePaths,
} from './shared.ts'

const AGY_EXTRACT_OPTIONS: ExtractOptions = {
  idKeys: ['modelName', 'id', 'model', 'name', 'slug'],
  labelKeys: ['label', 'displayName', 'display_name', 'name'],
  mapValueAsId: true,
}

export const discoverAgy = (ctx: DiscoveryContext) => {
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
