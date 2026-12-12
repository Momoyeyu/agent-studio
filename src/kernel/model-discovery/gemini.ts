import { join } from 'node:path'
import type { DiscoveryContext } from './context.ts'
import {
  asNonEmptyString,
  asRecord,
  collectFlexibleModels,
  extractModelCandidate,
  safeReadJson,
  uniquePaths,
} from './shared.ts'

export const discoverGemini = (ctx: DiscoveryContext) => {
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
