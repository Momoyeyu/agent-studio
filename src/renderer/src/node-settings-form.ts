import {
  extractModelFromArgs,
  parseCliTokens,
  tokenizeStartupCommand,
} from '../../shared/cli-flags.ts'
import { resolveNodeBrand, resolveNodeDisplayConfig } from '../../shared/node-config.ts'
import type {
  AgentNode,
  CommandPreset,
  NativeLaunchOptions,
  NodeInteractionState,
  NodeRole,
  NodeStatus,
  PermissionMode,
  UpdateNodeSettingsInput,
} from '../../shared/types.ts'
import {
  allowedArguments,
  nativeLaunchSupport,
  resolvePresetBrand,
} from './native-controls-view.ts'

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

/** Only orphaned aliases carry resolved_brand. Keep every configured alias distinct. */
export const effectivePresetId = (node: Pick<AgentNode, 'preset_id' | 'resolved_brand'>): string =>
  node.resolved_brand ?? node.preset_id

export const resolveHandoffInitialModel = (
  node: Pick<AgentNode, 'preset_id' | 'resolved_brand' | 'model'>,
  targetPresetId: string
): string => (targetPresetId === effectivePresetId(node) ? (node.model ?? '') : '')

export interface NodeSettingsDraft {
  name: string
  emoji: string
  presetId?: string
  model: string
  mode: PermissionMode
  startupCommand: string
  keepAwake: boolean
  /** Effort and swarm the user changed; omitted fields keep the current value. */
  launch?: NativeLaunchOptions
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
    ...draft.launch,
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
    normalized(patch.startup_command) !== normalized(node.startup_command)) ||
  patch.effort !== undefined ||
  patch.swarm !== undefined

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

export interface SwarmBadgeState {
  enabled: boolean
  label: string
  tooltip: string
}

/**
 * Header Swarm pill for a swarm-capable CLI. `node.swarm` is the stored launch setting (a live
 * session's swarm mode is not observable), so `null`/`undefined` and custom startup commands
 * render nothing, while an explicit `false` stays visible as a muted "off" pill.
 */
export const resolveSwarmBadge = (
  node: Pick<
    AgentNode,
    'preset_id' | 'resolved_brand' | 'startup_command' | 'swarm' | 'session_id'
  >,
  preset?: CommandPreset | null,
  presets: readonly CommandPreset[] = []
): SwarmBadgeState | null => {
  if (node.startup_command?.trim() || typeof node.swarm !== 'boolean') return null
  const links =
    preset && !presets.some((item) => item.id === preset.id) ? [preset, ...presets] : presets
  const brand = resolvePresetBrand(links, node.preset_id, {
    segmentBasePresetId: node.resolved_brand,
    startupCommand: node.startup_command,
  })
  if (!nativeLaunchSupport(brand).swarm) return null
  const stateLabel = node.swarm ? '开启' : '关闭'
  const tooltip = node.session_id
    ? `Swarm 启动设置：${stateLabel}（仅对新会话生效；重启会接续当前会话）`
    : `Swarm 启动设置：${stateLabel}（首次发送消息创建会话时生效）`
  return { enabled: node.swarm, label: node.swarm ? 'Swarm' : 'Swarm 关', tooltip }
}

export type SwarmSessionCommand = '/swarm on' | '/swarm off'

export interface SwarmSessionGuard {
  /** Explain that the launch setting cannot change an existing session by restarting. */
  showNotice: boolean
  /** Explicit in-session toggle to offer, or `null` when the choice has no `/swarm` spelling. */
  command: SwarmSessionCommand | null
  send: SessionModelSendGuard
}

const swarmSessionCommand = (target: boolean | null): SwarmSessionCommand | null => {
  if (target === true) return '/swarm on'
  if (target === false) return '/swarm off'
  return null
}

const supportsSessionSwarmCommand = (brand: string): boolean => {
  const args = allowedArguments(brand, '/swarm')
  return Boolean(args?.includes('on') && args.includes('off'))
}

/**
 * Changing Swarm on a node that already has a session is a no-op on restart: Kimi reads
 * `KIMI_CODE_SWARM` only when creating a session and replays the recorded mode on resume.
 * Surface that fact and offer an explicit `/swarm on|off` for a live session; never auto-send.
 */
export const resolveSwarmSessionGuard = (input: {
  brand: string
  swarmChanged: boolean
  target: boolean | null
  hasSession: boolean
  brandChanged: boolean
  usingCustomCommand: boolean
  status: NodeStatus
  interaction?: Pick<NodeInteractionState, 'kind'> | null
}): SwarmSessionGuard => {
  const showNotice =
    input.swarmChanged && input.hasSession && !input.brandChanged && !input.usingCustomCommand
  const command =
    showNotice && supportsSessionSwarmCommand(input.brand)
      ? swarmSessionCommand(input.target)
      : null
  return {
    showNotice,
    command,
    send: resolveSessionModelSendGuard({
      status: input.status,
      interaction: input.interaction,
      supported: command !== null,
    }),
  }
}
