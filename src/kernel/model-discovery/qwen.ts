import { join } from 'node:path'
import type { DiscoveryContext } from './context.ts'
import {
  asNonEmptyString,
  asRecord,
  collectFlexibleModels,
  extractModelCandidate,
  type ModelCollector,
  safeReadJson,
  uniquePaths,
} from './shared.ts'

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

export const discoverQwen = (ctx: DiscoveryContext) => {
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
