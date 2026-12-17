import { useEffect, useState } from 'react'
import { parseCliCommand, resolveNodeBrand } from '../../shared/cli-flags.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../shared/presets.ts'
import type { CommandPreset, DiscoveredModel } from '../../shared/types.ts'
import { api } from './api.ts'

// Non-blocking hint only: the kernel rejects solely on backend 404 model_not_found, and an empty
// or failed model discovery list (or CLI-default blank model) must never produce a false warning.
export const resolveModelMismatchWarning = (
  model: string | null | undefined,
  models: readonly Pick<DiscoveredModel, 'id'>[]
): string | null => {
  const target = model?.trim() ?? ''
  if (!target || models.length === 0) return null
  if (models.some((item) => item.id === target)) return null
  return `模型 ${target} 不在可用列表中，启动时可能被 CLI 拒绝`
}

export const extractCommandModel = (
  command: string | null | undefined,
  presetId: string,
  presets: readonly CommandPreset[] = []
): string | null => {
  const trimmed = command?.trim() ?? ''
  if (!trimmed) return null
  const preset = presets.find((item) => item.id === presetId) ?? null
  const { brand, matchedPreset } = resolveNodeBrand(
    { preset_id: presetId, startup_command: trimmed },
    preset,
    presets
  )
  const resolvedBrand =
    brand || PUBLIC_CLI_CAPABILITIES[preset?.base_preset_id ?? presetId]?.brand || presetId
  return parseCliCommand(trimmed, resolvedBrand, matchedPreset).model
}

export const useModelMismatchWarning = (
  presetId: string,
  model: string | null | undefined,
  enabled = true
): string | null => {
  const [loadedPresetId, setLoadedPresetId] = useState('')
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const target = model?.trim() ?? ''

  useEffect(() => {
    let cancelled = false
    if (!enabled || !presetId || !target) return
    api
      .listModels(presetId)
      .then((res) => {
        if (cancelled) return
        setModels(res.models)
        setLoadedPresetId(presetId)
      })
      .catch(() => {
        if (cancelled) return
        setModels([])
        setLoadedPresetId(presetId)
      })
    return () => {
      cancelled = true
    }
  }, [presetId, target, enabled])

  if (loadedPresetId !== presetId) return null
  return resolveModelMismatchWarning(target, models)
}
