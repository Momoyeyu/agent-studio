import {
  isNativeLaunchValue,
  type NativeCapabilities,
  type NativeLaunchOptions,
} from '../shared/native-controls.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  HandoffNodeInput,
  PresetCapabilities,
} from '../shared/types.ts'
import { END_OF_OPTIONS, withOptions } from './launch-args.ts'
import { StudioRpcError } from './rpc-error.ts'

type OptionSpec = { flag: string; key?: string; aliases?: string[] }

const configKeyMatches = (key: string, value: string): boolean => {
  const trimmed = value.trimStart()
  if (!trimmed.startsWith(key)) return false
  return trimmed.slice(key.length).trimStart().startsWith('=')
}

/**
 * Drops every spelling of an option with its value (config options only for the same key). Tokens
 * after a `--` end-of-options marker are positional and kept verbatim.
 */
export const withoutOption = (args: readonly string[], spec: OptionSpec): string[] => {
  const names = [spec.flag, ...(spec.aliases ?? [])]
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ''
    if (arg === END_OF_OPTIONS) {
      out.push(...args.slice(i))
      break
    }
    const name = names.find((candidate) => arg === candidate || arg.startsWith(`${candidate}=`))
    if (!name) {
      out.push(arg)
      continue
    }
    const inline = arg === name ? null : arg.slice(name.length + 1)
    const value = inline ?? args[i + 1] ?? ''
    if (spec.key && !configKeyMatches(spec.key, value)) {
      out.push(arg)
      continue
    }
    if (inline === null) i += 1
  }
  return out
}

const effortArgs = (spec: OptionSpec, effort: string): string[] => [
  spec.flag,
  spec.key ? `${spec.key}=${effort}` : effort,
]

/**
 * Applies a node's launch settings on top of preset args and env. An intentional node value
 * replaces the same option in the preset instead of being skipped or duplicated. Effort, swarm and
 * an explicit node model apply to every launch, fresh or resumed: node metadata is the launch
 * authority, so a stale native session or global default cannot override it. Without a node model
 * (`null`, follow CLI default), the preset's own model flags stay as configured.
 */
export const applyNativeLaunch = (
  args: readonly string[],
  env: Record<string, string>,
  capabilities: PresetCapabilities | null,
  node: Pick<AgentNode, 'model' | 'effort' | 'swarm'>
): { args: string[]; env: Record<string, string> } => {
  let next = [...args]
  const native = capabilities?.native
  const modelArgs = node.model ? capabilities?.model_args?.(node.model) : undefined
  if (modelArgs?.[0]) {
    next = withoutOption(next, { flag: modelArgs[0], aliases: native?.model_aliases })
    if (native?.model_config) next = withoutOption(next, native.model_config)
    next = withOptions(next, modelArgs)
  }
  if (native?.effort && node.effort) {
    next = withOptions(withoutOption(next, native.effort), effortArgs(native.effort, node.effort))
  }
  const swarm = native?.swarm && typeof node.swarm === 'boolean' ? native.swarm : null
  const swarmEnv = swarm && node.swarm ? swarm.on : (swarm?.off ?? {})
  return { args: next, env: { ...env, ...swarmEnv } }
}

/** Effort levels a verified discovery source reported, by CLI brand and model (`*` for any). */
const effortLevelCache = new Map<string, readonly string[]>()

export const rememberEffortLevels = (
  brand: string,
  model: string | null,
  levels: readonly string[]
): void => {
  effortLevelCache.set(`${brand}\u0000${model ?? '*'}`, [...levels])
}

/** Forget the previous catalogue when a CLI changes or its refreshed data is unavailable. */
export const clearEffortLevels = (brand: string): void => {
  const prefix = `${brand}\u0000`
  for (const key of effortLevelCache.keys()) {
    if (key.startsWith(prefix)) effortLevelCache.delete(key)
  }
}

export const knownEffortLevels = (brand: string, model: string | null): readonly string[] | null =>
  (model ? effortLevelCache.get(`${brand}\u0000${model}`) : undefined) ??
  effortLevelCache.get(`${brand}\u0000*`) ??
  null

const launchError = (reason: string, message: string) =>
  new StudioRpcError(message, { code: `native_launch.${reason}` })

export const nativeCapabilitiesFor = (brand: string): NativeCapabilities | null =>
  PUBLIC_CLI_CAPABILITIES[brand]?.native ?? null

/**
 * Gates launch settings before any task, node or predecessor changes. Values outside a verified
 * level list are refused; without such a list only the value's shape is checked.
 */
export const validateNativeLaunch = (
  brand: string,
  startupCommand: string | null,
  options: NativeLaunchOptions,
  model: string | null = null
): void => {
  const hasSwarm = typeof options.swarm === 'boolean'
  if (!options.effort && !hasSwarm) return
  const label = PUBLIC_CLI_CAPABILITIES[brand]?.display_name ?? brand
  if (startupCommand?.trim()) {
    throw launchError('custom_command', 'A custom startup command keeps its own launch flags.')
  }
  const native = nativeCapabilitiesFor(brand)
  if (options.effort) {
    if (!native?.effort) throw launchError('unsupported', `${label} has no launch effort option.`)
    if (!isNativeLaunchValue(options.effort)) {
      throw launchError('invalid_value', `Invalid effort level "${options.effort}".`)
    }
    const levels = knownEffortLevels(brand, model)
    if (levels && !levels.includes(options.effort)) {
      throw launchError(
        'unsupported_value',
        `${label}${model ? ` ${model}` : ''} supports effort ${levels.join(', ')}.`
      )
    }
  }
  if (hasSwarm && !native?.swarm) throw launchError('unsupported', `${label} has no swarm setting.`)
}

/** Public CLI brand of a preset, following alias inheritance (`base_preset_id`). */
export const presetBrand = (presets: readonly CommandPreset[], presetId: string): string => {
  let current = presets.find((preset) => preset.id === presetId)
  for (let depth = 0; current?.base_preset_id && depth < 8; depth += 1) {
    const baseId: string = current.base_preset_id
    current = presets.find((preset) => preset.id === baseId) ?? {
      ...current,
      id: baseId,
      base_preset_id: null,
    }
  }
  return current?.id ?? presetId
}

/** Validated launch fields for a new node; omitted options become `null` (the CLI default). */
export const nodeLaunchFields = (
  presets: readonly CommandPreset[],
  presetId: string,
  startupCommand: string | null,
  options: NativeLaunchOptions,
  model: string | null
): Required<NativeLaunchOptions> => {
  validateNativeLaunch(presetBrand(presets, presetId), startupCommand, options, model)
  return {
    effort: options.effort?.trim() || null,
    swarm: typeof options.swarm === 'boolean' ? options.swarm : null,
  }
}

const inheritedOption = <T>(
  requested: T | null | undefined,
  previous: T | null | undefined,
  inherits: boolean
): T | null => {
  if (requested !== undefined) return requested ?? null
  return inherits ? (previous ?? null) : null
}

/**
 * Launch options of a handoff successor. Explicit input wins (`null` clears); a same-CLI handoff
 * keeps the predecessor's options, and another CLI starts from its own defaults.
 */
export const nextLaunchOptions = (
  input: Pick<HandoffNodeInput, 'effort' | 'swarm'>,
  previous: Pick<AgentNode, 'effort' | 'swarm'>,
  inherits: boolean
): Required<NativeLaunchOptions> => ({
  effort: inheritedOption(
    input.effort === undefined ? undefined : input.effort?.trim() || null,
    previous.effort,
    inherits
  ),
  swarm: inheritedOption(input.swarm, previous.swarm, inherits),
})
