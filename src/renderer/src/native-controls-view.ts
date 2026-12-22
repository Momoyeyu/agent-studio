import {
  NATIVE_COMMAND_BLOCKS,
  NATIVE_COMMAND_ERROR_PREFIX,
  type NativeCatalog,
  type NativeCommandBlock,
  type NativeCommandError,
  type NativeCommandOrigin,
  type NativeCommandResult,
  type NativeCommandStatus,
  type NativeLaunchControl,
  type NativeLaunchOptions,
  parseNativeCommandLine,
} from '../../shared/native-controls.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../shared/presets.ts'
import type { CommandPreset } from '../../shared/types.ts'

/** Badge tones used here; structurally the `@/ui` BadgeTone, kept local so Node tests import it. */
export type NativeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

type PresetLink = Pick<CommandPreset, 'id' | 'base_preset_id'>

/** Public CLI brand of a preset through alias inheritance, resolved like the kernel does. */
export const resolvePresetBrand = (presets: readonly PresetLink[], presetId: string): string => {
  let current: PresetLink | undefined = presets.find((preset) => preset.id === presetId)
  for (let depth = 0; current?.base_preset_id && depth < 8; depth += 1) {
    const baseId: string = current.base_preset_id
    current = presets.find((preset) => preset.id === baseId) ?? { id: baseId, base_preset_id: null }
  }
  return current?.id ?? presetId
}

export interface NativeLaunchSupport {
  effort: boolean
  swarm: boolean
}

/** Launch controls the CLI declares; the desktop shows only these. */
export const nativeLaunchSupport = (brand: string): NativeLaunchSupport => {
  const native = PUBLIC_CLI_CAPABILITIES[brand]?.native
  return { effort: Boolean(native?.effort), swarm: Boolean(native?.swarm) }
}

/** What a custom startup command takes over, listing only the options this CLI has. */
export const customCommandHint = (support: NativeLaunchSupport): string => {
  const owned = ['权限模式', '模型', ...(support.effort ? ['推理强度'] : [])]
  if (support.swarm) owned.push('Swarm')
  return `使用自定义启动指令时，${owned.join('、')}与 Session ID 由指令决定`
}

export type SwarmChoice = 'default' | 'on' | 'off'

export const swarmChoice = (value: boolean | null | undefined): SwarmChoice => {
  if (value === true) return 'on'
  return value === false ? 'off' : 'default'
}

export const swarmValue = (choice: SwarmChoice): boolean | null =>
  choice === 'default' ? null : choice === 'on'

export interface NativeLaunchDraft {
  effort: string
  swarm: SwarmChoice
}

export const DEFAULT_NATIVE_DRAFT: NativeLaunchDraft = { effort: '', swarm: 'default' }

export const nativeDraftOf = (
  options: NativeLaunchOptions | null | undefined
): NativeLaunchDraft => ({
  effort: options?.effort?.trim() ?? '',
  swarm: swarmChoice(options?.swarm),
})

/** A new task or recruit: explicit, supported choices only; anything else keeps the CLI default. */
export const newNodeLaunchFields = (
  draft: NativeLaunchDraft,
  support: NativeLaunchSupport,
  usingCustomCommand: boolean
): NativeLaunchOptions => {
  if (usingCustomCommand) return {}
  const effort = draft.effort.trim()
  return {
    ...(support.effort && effort ? { effort } : {}),
    ...(support.swarm && draft.swarm !== 'default' ? { swarm: draft.swarm === 'on' } : {}),
  }
}

/**
 * Handoff and settings: only fields the user changed from the shown baseline (the inherited or
 * current value). Omitted fields keep or inherit; `null` clears back to the CLI default.
 */
export const changedLaunchFields = (
  draft: NativeLaunchDraft,
  baseline: NativeLaunchDraft,
  support: NativeLaunchSupport,
  usingCustomCommand: boolean
): NativeLaunchOptions => {
  if (usingCustomCommand) return {}
  const effort = draft.effort.trim()
  return {
    ...(support.effort && effort !== baseline.effort.trim() ? { effort: effort || null } : {}),
    ...(support.swarm && draft.swarm !== baseline.swarm ? { swarm: swarmValue(draft.swarm) } : {}),
  }
}

/** Effort values worth offering for a brand: a node catalog of that brand, when it listed any. */
export const catalogEffortValues = (
  catalog: Pick<NativeCatalog, 'brand' | 'launch'> | null,
  brand: string
): Pick<NativeLaunchControl, 'values' | 'source'> | null => {
  const effort = catalog?.brand === brand ? catalog.launch.effort : null
  return effort?.values?.length ? { values: effort.values, source: effort.source } : null
}

const readErrorCode = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null

const errorDetail = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error ?? '')).trim()

export type NativeLaunchErrorReason =
  | 'custom_command'
  | 'unsupported'
  | 'invalid_value'
  | 'unsupported_value'

export const NATIVE_LAUNCH_ERROR_TEXT: Record<NativeLaunchErrorReason, string> = {
  custom_command: '自定义启动指令自带启动参数，不能再设置推理强度或 Swarm',
  unsupported: '所选 CLI 不支持该启动选项',
  invalid_value: '推理强度须以小写字母开头，只含小写字母、数字、- 或 _',
  unsupported_value: '所选 CLI 或模型不支持该推理强度',
}

const NATIVE_LAUNCH_PREFIX = 'native_launch.'

/** Localized text for a `native_launch.<reason>` rejection; `null` for any other error. */
export const formatNativeLaunchError = (error: unknown): string | null => {
  const code = readErrorCode(error)
  if (!code?.startsWith(NATIVE_LAUNCH_PREFIX)) return null
  const reason = code.slice(NATIVE_LAUNCH_PREFIX.length) as NativeLaunchErrorReason
  return NATIVE_LAUNCH_ERROR_TEXT[reason] ?? '启动选项无效'
}

export const NATIVE_COMMAND_ERROR_TEXT: Record<NativeCommandError, string> = {
  permission: '无权向该 Agent 发送原生命令',
  invalid_line: '原生命令须是以 / 开头的单行命令，且不含控制字符',
  not_found: '找不到该 Agent，它可能已被删除',
}

/** Thrown command errors in Chinese; uncoded transport failures keep a localized prefix. */
export const formatNativeCommandError = (error: unknown): string => {
  const code = readErrorCode(error)
  if (code === 'pasted_before_blocker') return '命令已粘贴但未提交，请检查终端'
  if (code?.startsWith(NATIVE_COMMAND_ERROR_PREFIX)) {
    const reason = code.slice(NATIVE_COMMAND_ERROR_PREFIX.length) as NativeCommandError
    return NATIVE_COMMAND_ERROR_TEXT[reason] ?? '原生命令未发送'
  }
  const detail = errorDetail(error)
  return detail ? `原生命令未发送：${detail}` : '原生命令未发送，请稍后重试'
}

export const NATIVE_COMMAND_BLOCK_TEXT: Record<NativeCommandBlock, string> = {
  not_running: '该 Agent 的 CLI 未在运行，请先启动',
  custom_command: '自定义启动指令或 Shell 不接收原生命令',
  unsupported: 'CLI 不接受该命令的这些参数',
  dialog_pending: '终端中有待处理的对话框或选择器，请先在终端作答',
  busy: 'CLI 正忙，请等它空闲后再发送',
  draft_pending: '该 Agent 有未发送的输入，请先发送或清空',
  queued: '该 Agent 还有排队中的输入',
  stale: '发送前 Agent 状态已变化，命令未发送',
  unverified_command: '该 CLI 会把未知命令当作消息发给模型，请先观察命令列表',
  persistence_unacknowledged: '该命令可能保存为默认设置，需要先确认',
}

export const isNativeCommandBlock = (reason: unknown): reason is NativeCommandBlock =>
  typeof reason === 'string' && (NATIVE_COMMAND_BLOCKS as readonly string[]).includes(reason)

/** Exact argument tails a known command accepts, from the capability data. */
export const allowedArguments = (brand: string, name: string): string[] | null =>
  PUBLIC_CLI_CAPABILITIES[brand]?.native?.commands?.find((command) => command.name === name)
    ?.arguments ?? null

/** Why a blocked command did not reach the CLI, in Chinese; never the kernel's English detail. */
export const nativeBlockText = (reason: string | null, brand: string, command: string): string => {
  if (!isNativeCommandBlock(reason)) return '命令未发送'
  if (reason === 'unsupported' && !PUBLIC_CLI_CAPABILITIES[brand]) {
    return '该 Agent 不是受支持的公开 CLI，不能发送原生命令'
  }
  const allowed = reason === 'unsupported' ? allowedArguments(brand, command) : null
  const text = NATIVE_COMMAND_BLOCK_TEXT[reason]
  return allowed?.length ? `${text}（${command} 仅接受 ${allowed.join(' 或 ')}）` : text
}

const RESULT_REASON_TEXT: Record<string, string> = {
  process_replaced: '发送后 CLI 进程已被替换，之后的输出不归属于这条命令',
  pasted_before_blocker: '命令已进入 CLI 输入框但未提交，请在终端清除它或先回答 CLI',
}

/**
 * The reason line of a result in Chinese, or `null` when there is nothing to add. Picker labels
 * are CLI text and shown separately; unrecognized rejection reasons defer to the CLI's own lines.
 */
export const nativeResultReasonText = (
  result: Pick<NativeCommandResult, 'status' | 'reason' | 'command'>,
  brand: string
): string | null => {
  if (result.status === 'blocked') return nativeBlockText(result.reason, brand, result.command)
  const known = result.reason ? RESULT_REASON_TEXT[result.reason] : undefined
  if (known) return known
  if (result.status === 'awaiting_input') return '请在终端中作答，Studio 不会自动选择或确认'
  if (result.status === 'rejected') return '命令被 CLI 拒绝，详见下方 CLI 输出'
  if (result.status === 'sent') return '已输入命令，屏幕上尚未看到生效确认'
  return null
}

export const NATIVE_STATUS_META: Record<NativeCommandStatus, { label: string; tone: NativeTone }> =
  {
    applied: { label: '已生效', tone: 'success' },
    sent: { label: '已发送', tone: 'accent' },
    awaiting_input: { label: '等待作答', tone: 'warning' },
    rejected: { label: 'CLI 已拒绝', tone: 'danger' },
    blocked: { label: '未发送', tone: 'neutral' },
  }

export const NATIVE_ORIGIN_LABEL: Record<NativeCommandOrigin, string> = {
  capability: '能力表',
  help: 'CLI 帮助',
  observed: '已观察',
}

export const NATIVE_SOURCE_LABEL: Record<NativeLaunchControl['source'], string> = {
  capability: '能力表',
  help: 'CLI 帮助',
  catalog: '模型目录',
}

const PERSISTENCE_TEXT: Record<string, string> = {
  'claude /model': '可能把该模型保存为新 Claude Code 会话的默认值',
  'claude /effort': '可能把推理强度保存为新 Claude Code 会话的默认值',
  'codex /fast': '会把快速档位保存到 Codex 配置',
  'kimi /model': '在选择器中按 Enter 会保存到 Kimi 配置，按 Alt+S 仅对本会话生效',
}

/** The persistence effect of a command in Chinese, generic for CLIs not described here. */
export const persistenceText = (brand: string, name: string): string =>
  PERSISTENCE_TEXT[`${brand} ${name}`] ?? '可能保存为该 CLI 的默认设置'

/** Side effects reported with a result: known persistence effects in Chinese, others verbatim. */
export const sideEffectTexts = (
  brand: string,
  effects: readonly string[]
): Array<{ text: string; verbatim: boolean }> => {
  const native = PUBLIC_CLI_CAPABILITIES[brand]?.native
  return effects.map((effect) => {
    const known = native?.persistent_commands?.find((item) => item.effect === effect)
    return known
      ? { text: persistenceText(brand, known.name), verbatim: false }
      : { text: effect, verbatim: true }
  })
}

/** Inline validation of the slash input; `null` when it can be sent (or is still empty). */
export const slashLineError = (line: string): string | null => {
  if (!line) return null
  if (!line.startsWith('/')) return '原生命令以 / 开头'
  return parseNativeCommandLine(line)
    ? null
    : '命令须为单行，名称只含字母、数字和 . _ : -，且不超过 512 字节'
}

/** The persistence effect declared for the command a line would run, if any. */
export const linePersistence = (
  catalog: Pick<NativeCatalog, 'commands'> | null,
  line: string
): { name: string; effect: string } | null => {
  const name = parseNativeCommandLine(line)?.name
  const effect = name ? catalog?.commands.find((item) => item.name === name)?.persistence : null
  return name && effect ? { name, effect } : null
}

const SESSION_ONLY_ROUTES: Record<string, { key: 'model' | 'effort'; label: string }> = {
  '/model': { key: 'model', label: '模型' },
  '/effort': { key: 'effort', label: '推理强度' },
}

/** The launch option that sets the same thing without saving a user default, when one exists. */
export const sessionOnlyRoute = (
  catalog: Pick<NativeCatalog, 'launch'> | null,
  name: string
): { label: string; syntax: string } | null => {
  const route = SESSION_ONLY_ROUTES[name]
  const control = route ? catalog?.launch[route.key] : null
  return route && control ? { label: route.label, syntax: control.syntax } : null
}

/** Screen lines to show as CLI output; kernel notes (a block, an unsubmitted paste) are not. */
export const resultEvidence = (
  result: Pick<NativeCommandResult, 'status' | 'reason' | 'evidence'>
): string[] =>
  result.status === 'blocked' || result.reason === 'pasted_before_blocker' ? [] : result.evidence

const UNAVAILABLE_LABEL: Record<string, string> = {
  'live command list': '实时命令列表',
  'CLI help': 'CLI 帮助',
  'launch options': '启动选项',
}

const unavailableReason = (what: string, reason: string, observeRequested: boolean): string => {
  if (isNativeCommandBlock(reason)) return NATIVE_COMMAND_BLOCK_TEXT[reason]
  if (what === 'live command list') {
    return observeRequested ? '本次未能读取命令面板' : '尚未观察，可点击观察命令列表读取'
  }
  return what === 'launch options' ? '自定义启动指令自带启动参数' : '暂时无法读取'
}

/**
 * Sources the kernel could not read, in Chinese and without repeats; free-form kernel reasons are
 * never shown. `kind` is the kernel's source name, `key` is unique per row.
 */
export const unavailableTexts = (
  catalog: Pick<NativeCatalog, 'unavailable'>,
  observeRequested: boolean
): Array<{ key: string; kind: string; label: string; reason: string }> => {
  const rows = new Map<string, { key: string; kind: string; label: string; reason: string }>()
  for (const { what, reason } of catalog.unavailable) {
    const text = unavailableReason(what, reason, observeRequested)
    const label = UNAVAILABLE_LABEL[what] ?? '部分信息'
    const key = `${what}\u0000${text}`
    if (!rows.has(key)) rows.set(key, { key, kind: what, label, reason: text })
  }
  return [...rows.values()]
}

const envAssignments = (env: Record<string, string>): string =>
  Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ')

/**
 * Launch syntax for display. The env-based swarm switch reads from the same capability data in
 * Chinese; flags are shown exactly as the kernel spells them.
 */
export const launchSyntaxText = (
  name: 'model' | 'effort' | 'swarm',
  control: Pick<NativeLaunchControl, 'syntax'>,
  brand: string
): string => {
  const swarm = name === 'swarm' ? PUBLIC_CLI_CAPABILITIES[brand]?.native?.swarm : undefined
  return swarm
    ? `环境变量 ${envAssignments(swarm.on)}（开启）/ ${envAssignments(swarm.off)}（关闭）`
    : control.syntax
}

/** Current launch value in Chinese: the explicit setting, or the CLI default. */
export const launchStateText = (value: string | boolean | null | undefined): string => {
  if (value === true) return '开启'
  if (value === false) return '关闭'
  return value?.trim() ? value.trim() : '默认'
}
