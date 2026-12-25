import type { AgentNode, UpdateNodeSettingsInput } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { assertModelSaveAllowed } from './model-validation.ts'
import { nextLaunchOptions, presetBrand, validateNativeLaunch } from './native-launch.ts'
import { resolvePreset } from './preset-resolution.ts'
import type { StudioService } from './service.ts'

const optionalTrimmed = (value: string | null | undefined): string | null | undefined =>
  value === undefined ? undefined : value?.trim() || null

export const updateNodeSettings = (
  service: StudioService,
  input: UpdateNodeSettingsInput,
  callerId?: string | null,
  options: { modelBackendError?: unknown } = {}
): AgentNode => {
  const db: StudioDb = service.db
  const node = service.resolveNode(input.task_id, input.target, callerId)
  const patch: Parameters<StudioDb['updateNode']>[1] = {}

  if (input.name !== undefined) {
    const name = input.name.trim()
    if (!name) throw new Error('Node name cannot be empty')
    if (db.hasNodeByName(node.task_id, name, node.id)) {
      throw new Error(`Node name "${name}" already exists in this task`)
    }
    patch.name = name
  }
  if (input.emoji !== undefined) patch.emoji = optionalTrimmed(input.emoji)
  if (input.keep_awake !== undefined) patch.keep_awake = input.keep_awake ? 1 : 0

  const startupCommand = optionalTrimmed(input.startup_command)
  const nextStartupCommand = startupCommand === undefined ? node.startup_command : startupCommand
  if (startupCommand !== undefined) patch.startup_command = startupCommand

  let presetId = node.preset_id
  if (input.preset_id !== undefined) {
    const presets = db.listPresets()
    presetId = resolvePreset(db, input.preset_id, presets).preset.id
    patch.preset_id = presetId
  }

  let nextModel = node.model
  if (nextStartupCommand) {
    nextModel = null
    patch.model = null
    patch.mode = 'default'
  } else {
    const model = optionalTrimmed(input.model)
    if (model !== undefined) {
      nextModel = model
      patch.model = model
    }
    if (input.mode !== undefined) patch.mode = input.mode
  }

  const presetChanged = presetId !== node.preset_id
  if ((presetChanged || startupCommand !== undefined) && node.detected_model_source !== 'session') {
    Object.assign(
      patch,
      service.staticModelFields(presetId, nextModel, nextStartupCommand, db.listPresets())
    )
  }

  // Launch options follow the CLI: another brand or a custom command starts from its defaults.
  const presets = db.listPresets()
  const brand = presetBrand(presets, presetId)
  const keepsCli = brand === presetBrand(presets, node.preset_id) && !nextStartupCommand
  const launch = nextLaunchOptions(input, node, keepsCli)
  validateNativeLaunch(brand, nextStartupCommand, launch, nextModel)
  Object.assign(patch, launch)

  assertModelSaveAllowed(nextModel, options.modelBackendError)
  db.updateNode(node.id, patch)
  const task = db.getTask(node.task_id)
  service.emit.nodes(node.task_id, task ? service.syncTaskManifest(task) : null)
  return service.requireNode(node.id)
}
