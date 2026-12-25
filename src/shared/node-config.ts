import {
  extractModelFromArgs,
  inferModeFromArgs,
  parseCliTokens,
  resolveNodeBrand,
  tokenizeStartupCommand,
} from './cli-flags.ts'
import { extractCommandSessionId, extractFreshClaudeSessionId } from './handoff-command.ts'
import {
  normalizeExecutableName,
  PUBLIC_CLI_CAPABILITIES,
  permissionModesForPreset,
  skipCommandEnvPrefix,
} from './presets.ts'
import type { AgentNode, CommandPreset, PermissionMode } from './types.ts'

export {
  extractModelFromArgs,
  extractProfileFromArgs,
  inferModeFromArgs,
  type ParsedCliOptions,
  parseCliCommand,
  resolveNodeBrand,
} from './cli-flags.ts'

export type NodeModelSource = 'explicit' | 'command' | 'session' | 'config' | 'default'

export interface NodeDisplayConfig {
  brand: string
  cliLabel: string
  startupCommand: string | null
  model: string | null
  modelSource: NodeModelSource
  mode: PermissionMode
  modeLabel: string
  sessionId: string | null
}

const resolveModelSource = (
  explicitModel: string | null,
  commandModel: string | null,
  detectedModel: string | null,
  detectedSource: AgentNode['detected_model_source']
): NodeModelSource => {
  if (detectedModel && detectedSource === 'session') return 'session'
  if (commandModel) return 'command'
  if (explicitModel) return 'explicit'
  if (detectedModel) return 'config'
  return 'default'
}

export const resolveNodeDisplayConfig = (
  node: Pick<
    AgentNode,
    | 'preset_id'
    | 'resolved_brand'
    | 'model'
    | 'mode'
    | 'startup_command'
    | 'session_id'
    | 'detected_model'
    | 'detected_model_source'
  >,
  preset?: CommandPreset | null,
  presets: readonly CommandPreset[] = []
): NodeDisplayConfig => {
  const startupCommand = node.startup_command?.trim() || null
  const startupTokens = startupCommand ? tokenizeStartupCommand(startupCommand) : []
  const { brand, preset: resolvedPreset, matchedPreset } = resolveNodeBrand(node, preset, presets)
  const parsed = startupCommand ? parseCliTokens(startupTokens, brand, matchedPreset) : null
  const presetFlags = resolvedPreset?.args ?? []
  const presetModel = presetFlags.length > 0 ? extractModelFromArgs(presetFlags, brand) : null
  const presetMode = presetFlags.length > 0 ? inferModeFromArgs(presetFlags, brand) : null

  const explicitModel = node.model?.trim() || null
  const commandModel = parsed?.model ?? presetModel
  const detectedModel = node.detected_model?.trim() || null
  const sessionModel = node.detected_model_source === 'session' ? detectedModel : null
  const modelSource = resolveModelSource(
    explicitModel,
    commandModel,
    detectedModel,
    node.detected_model_source
  )
  const model = sessionModel ?? commandModel ?? explicitModel ?? detectedModel

  const explicitMode = node.mode && node.mode !== 'default' ? node.mode : null
  const mode: PermissionMode = explicitMode ?? parsed?.mode ?? presetMode ?? 'default'

  const caps = PUBLIC_CLI_CAPABILITIES[brand]
  const executableLabel = startupCommand
    ? normalizeExecutableName(startupTokens[skipCommandEnvPrefix(startupTokens)])
    : null
  const cliLabel =
    resolvedPreset?.display_name ??
    preset?.display_name ??
    caps?.display_name ??
    executableLabel ??
    node.preset_id

  const modeLabel =
    permissionModesForPreset(resolvedPreset ?? preset).find((opt) => opt.id === mode)?.label ??
    caps?.permission_modes.find((opt) => opt.id === mode)?.label ??
    mode

  const sessionId =
    node.session_id?.trim() ||
    (startupCommand
      ? (extractCommandSessionId(startupCommand) ?? extractFreshClaudeSessionId(startupCommand))
      : null)

  return {
    brand,
    cliLabel,
    startupCommand,
    model,
    modelSource,
    mode,
    modeLabel,
    sessionId,
  }
}
