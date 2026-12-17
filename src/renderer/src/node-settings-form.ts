import {
  extractModelFromArgs,
  parseCliTokens,
  tokenizeStartupCommand,
} from '../../shared/cli-flags.ts'
import { resolveNodeBrand, resolveNodeDisplayConfig } from '../../shared/node-config.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  NodeInteractionState,
  NodeRole,
  NodeStatus,
  PermissionMode,
  UpdateNodeSettingsInput,
} from '../../shared/types.ts'

const SLASH_MODEL_BRANDS = new Set(['claude', 'codex'])

export const resolveTopologyRole = (
  node: Pick<AgentNode, 'role'>,
  hasChildren: boolean
): NodeRole => (hasChildren || node.role === 'leader' ? 'leader' : 'worker')

export const topologyRoleLabel = (role: NodeRole): string =>
  role === 'leader' ? 'Leader' : 'Worker'

export const resolveStartupDefaultModel = (
  node: Pick<AgentNode, 'preset_id' | 'model' | 'startup_command'>,
  preset?: CommandPreset | null,
  presets: readonly CommandPreset[] = []
): string | null => {
  const command = node.startup_command?.trim() || ''
  if (command) {
    const { brand, matchedPreset } = resolveNodeBrand(node, preset, presets)
    const parsed = parseCliTokens(tokenizeStartupCommand(command), brand, matchedPreset)
    if (parsed.model) return parsed.model
  }
  return node.model?.trim() || null
}

export const resolveModelBadgeSummary = (
  node: Pick<
    AgentNode,
    | 'preset_id'
    | 'model'
    | 'mode'
    | 'startup_command'
    | 'session_id'
    | 'detected_model'
    | 'detected_model_source'
  >,
  preset?: CommandPreset | null,
  presets: readonly CommandPreset[] = []
) => {
  const display = resolveNodeDisplayConfig(node, preset, presets)
  const sessionModel =
    node.detected_model_source === 'session' ? node.detected_model?.trim() || null : null
  const startupDefault = resolveStartupDefaultModel(node, preset, presets)
  const startupLabel = startupDefault ?? 'CLI 默认'
  const explanation =
    sessionModel && sessionModel !== startupDefault
      ? `当前会话：${sessionModel} · 启动默认：${startupLabel}`
      : null
  return { display, sessionModel, startupDefault, startupLabel, explanation }
}

export interface ModelPickerRowState {
  isSession: boolean
  isStartupDefault: boolean
  showStartupPin: boolean
}

export const resolveModelPickerRowState = (
  rowId: string,
  sessionModel: string | null,
  startupDefault: string | null
): ModelPickerRowState => {
  const startupId = startupDefault ?? ''
  const isSession = rowId === (sessionModel ?? startupId)
  const isStartupDefault = rowId === startupId
  return { isSession, isStartupDefault, showStartupPin: isStartupDefault && !isSession }
}

export const formatModelIdLabel = (id: string, maxLength = 30): string => {
  const chars = [...id]
  if (chars.length <= maxLength || maxLength < 3) return id
  const headLength = Math.floor((maxLength - 1) * 0.45)
  const tailLength = maxLength - 1 - headLength
  return `${chars.slice(0, headLength).join('')}…${chars.slice(-tailLength).join('')}`
}

export const startupCommandSpecifiesModel = (
  command: string | null | undefined,
  brand = ''
): boolean => {
  const trimmed = command?.trim() || ''
  if (!trimmed) return false
  return Boolean(extractModelFromArgs(tokenizeStartupCommand(trimmed), brand))
}

export const resolveHandoffInitialModel = (
  node: Pick<AgentNode, 'preset_id' | 'model'>,
  targetPresetId: string
): string => (targetPresetId === node.preset_id ? (node.model ?? '') : '')

export interface NodeSettingsDraft {
  name: string
  emoji: string
  presetId: string
  model: string
  mode: PermissionMode
  startupCommand: string
  keepAwake: boolean
}

export type NodeSettingsPatch = Omit<UpdateNodeSettingsInput, 'task_id' | 'target'>

export const isNodeKeepAwake = (node: Pick<AgentNode, 'keep_awake'>): boolean =>
  node.keep_awake === 1

export const buildNodeSettingsPatch = (draft: NodeSettingsDraft): NodeSettingsPatch => {
  const startupCommand = draft.startupCommand.trim() || null
  const usingCustomCommand = Boolean(startupCommand)
  return {
    name: draft.name.trim(),
    emoji: draft.emoji.trim() || null,
    preset_id: draft.presetId,
    model: usingCustomCommand ? null : draft.model.trim() || null,
    mode: usingCustomCommand ? 'default' : draft.mode,
    startup_command: startupCommand,
    keep_awake: draft.keepAwake,
  }
}

const normalized = (value: string | null | undefined): string => value?.trim() ?? ''

export const hasLaunchConfigChanges = (
  node: Pick<AgentNode, 'preset_id' | 'model' | 'mode' | 'startup_command'>,
  patch: NodeSettingsPatch
): boolean =>
  (patch.preset_id !== undefined && patch.preset_id !== node.preset_id) ||
  (patch.model !== undefined && normalized(patch.model) !== normalized(node.model)) ||
  (patch.mode !== undefined && patch.mode !== node.mode) ||
  (patch.startup_command !== undefined &&
    normalized(patch.startup_command) !== normalized(node.startup_command))

export const supportsSessionModelSlashCommand = (
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  preset: CommandPreset | undefined,
  presets: readonly CommandPreset[]
): boolean => {
  const { brand } = resolveNodeBrand(node, preset, presets)
  return SLASH_MODEL_BRANDS.has(brand)
}

export interface SessionModelSendGuard {
  visible: boolean
  enabled: boolean
  reason: string | null
}

export const resolveSessionModelSendGuard = (input: {
  status: NodeStatus
  interaction?: Pick<NodeInteractionState, 'kind'> | null
  supported: boolean
}): SessionModelSendGuard => {
  if (!input.supported || (input.status !== 'idle' && input.status !== 'running')) {
    return { visible: false, enabled: false, reason: null }
  }
  if (input.status === 'running' || input.interaction) {
    return { visible: true, enabled: false, reason: '请等待当前回合结束后再操作' }
  }
  return { visible: true, enabled: true, reason: null }
}

export const resolvePresetPasteStyle = (
  node: Pick<AgentNode, 'preset_id' | 'startup_command'>,
  preset: CommandPreset | undefined,
  presets: readonly CommandPreset[]
): 'bracketed' | 'plain' => {
  const { brand } = resolveNodeBrand(node, preset, presets)
  return PUBLIC_CLI_CAPABILITIES[brand]?.paste_style ?? 'bracketed'
}

export const buildSlashModelInput = (
  model: string,
  pasteStyle: 'bracketed' | 'plain' = 'bracketed'
): { text: string; submit: string } | null => {
  const safe = [...model.trim()]
    .filter((ch) => {
      const code = ch.charCodeAt(0)
      return code > 32 && code !== 127
    })
    .join('')
  if (!safe) return null
  const command = `/model ${safe}`
  return {
    text: pasteStyle === 'bracketed' ? `\u001b[200~${command}\u001b[201~` : command,
    submit: '\r',
  }
}
