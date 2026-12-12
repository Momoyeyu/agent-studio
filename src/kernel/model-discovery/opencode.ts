import { join } from 'node:path'
import type { DiscoveryContext } from './context.ts'
import {
  asRecord,
  conciseDescription,
  extractModelCandidate,
  firstString,
  type ModelCollector,
  safeReadJson,
  uniquePaths,
} from './shared.ts'

const withProviderPrefix = (providerId: string, modelId: string): string =>
  modelId.startsWith(`${providerId}/`) ? modelId : `${providerId}/${modelId}`

const collectOpencodeProviders = (
  collector: ModelCollector,
  providers: Record<string, unknown>
) => {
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

export const discoverOpencode = (ctx: DiscoveryContext) => {
  const { roots, explicitFiles, opencodeConfigFile, collector } = ctx
  const settingsFiles = uniquePaths([
    ...(opencodeConfigFile ? [opencodeConfigFile] : []),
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
    if (providers) collectOpencodeProviders(collector, providers)
  }
}
