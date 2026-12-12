import { join } from 'node:path'
import type { DiscoveryContext } from './context.ts'
import {
  asNonEmptyString,
  asRecord,
  CLAUDE_ENV_MODEL_KEYS,
  collectFlexibleModels,
  extractModelCandidate,
  safeReadJson,
  uniquePaths,
} from './shared.ts'

const isClaudeModelEnvKey = (key: string): boolean =>
  CLAUDE_ENV_MODEL_KEYS.has(key) || /^ANTHROPIC_DEFAULT_.*_MODEL$/.test(key)

export const discoverClaude = (ctx: DiscoveryContext): boolean => {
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
