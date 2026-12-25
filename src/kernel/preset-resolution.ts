import {
  inferPresetFromStartupCommand,
  PUBLIC_CLI_CAPABILITIES,
  resolvePresetFallbackBrand,
} from '../shared/presets.ts'
import type { AgentNode, CommandPreset, PresetCapabilities } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { latestSegment } from './db-session-segments.ts'

export interface PresetMetadata {
  preset: CommandPreset | null
  brand: string
  label: string
}

const CUSTOM_COMMAND_LABEL = 'Custom command'

export const presetLaunchString = (preset: CommandPreset): string =>
  [preset.command, ...preset.args].join(' ')

export const matchPreset = (
  presets: readonly CommandPreset[],
  ref: string
): CommandPreset | undefined => {
  const lower = ref.trim().toLowerCase()
  return (
    presets.find((p) => p.id.toLowerCase() === lower) ??
    presets.find((p) => p.display_name.toLowerCase() === lower) ??
    presets.find((p) => presetLaunchString(p).toLowerCase() === lower)
  )
}

export const resolvePreset = (
  db: StudioDb,
  ref: string,
  presets?: readonly CommandPreset[]
): { preset: CommandPreset; capabilities: PresetCapabilities | null } => {
  const needle = ref.trim()
  const direct = presets ? presets.find((p) => p.id === needle) : db.getPreset(needle)
  const list = direct ? presets : (presets ?? db.listPresets())
  const preset = direct ?? (list ? matchPreset(list, needle) : undefined)
  if (!preset) {
    const available = (list ?? []).map((p) => `${p.id} (${presetLaunchString(p)})`).join(', ')
    throw new Error(`Unknown preset "${ref}". Available presets: ${available}`)
  }
  const capabilityRootId = preset.base_preset_id ?? preset.id
  const capabilities = PUBLIC_CLI_CAPABILITIES[capabilityRootId] ?? null
  return { preset, capabilities }
}

const builtinPresetFor = (
  brand: string,
  presets: readonly CommandPreset[]
): CommandPreset | null => {
  const caps = PUBLIC_CLI_CAPABILITIES[brand]
  if (!caps) return null
  const existing = presets.find((p) => p.id === brand)
  if (existing) return existing
  return {
    id: brand,
    base_preset_id: null,
    display_name: caps.display_name,
    command: caps.command,
    args: [],
    env: {},
    is_builtin: true,
    created_at: 0,
    updated_at: 0,
  }
}

export interface NodePresetRef {
  id?: string
  preset_id: string
  startup_command: string | null
  /** Overrides the latest-segment lookup when probing a node's earlier launch (handoff return). */
  segmentBasePresetId?: string | null
  /** Already-derived fallback brand (e.g. from `predecessorNode`); consulted before the latest segment. */
  resolved_brand?: string | null
}

const segmentBaseOf = (db: StudioDb, node: NodePresetRef): string | null => {
  if (node.segmentBasePresetId !== undefined) return node.segmentBasePresetId
  if (node.resolved_brand) return node.resolved_brand
  const segment = node.id ? latestSegment(db.db, node.id) : null
  // Builtin presets record `base_preset_id: null`, so their own `preset_id` is the brand.
  return segment ? (segment.base_preset_id ?? segment.preset_id) : null
}

/**
 * Resolves the launch preset for an EXISTING node. When the node's stored `preset_id` is gone from
 * `command_presets` (the user deleted an alias), degrades to its base brand — from the latest
 * session segment, a builtin id, or `startup_command` — so the node still launches with its own
 * model/effort/mode/swarm and `session_id`. Recruit/switch keep calling `resolvePreset` so unknown
 * preset names still fail loudly.
 */
export const resolveNodePreset = (
  db: StudioDb,
  node: NodePresetRef,
  presets: readonly CommandPreset[] = db.listPresets()
): { preset: CommandPreset; capabilities: PresetCapabilities | null } => {
  try {
    return resolvePreset(db, node.preset_id, presets)
  } catch (error) {
    const brand = resolvePresetFallbackBrand(presets, node.preset_id, {
      segmentBasePresetId: segmentBaseOf(db, node),
      startupCommand: node.startup_command,
    })
    const preset = builtinPresetFor(brand, presets)
    if (!preset) throw error
    console.warn(
      `[presets] preset "${node.preset_id}" not found; falling back to "${brand}" for node ${node.id ?? 'unknown'}`
    )
    return { preset, capabilities: PUBLIC_CLI_CAPABILITIES[brand] ?? null }
  }
}

/** Brand shown for a node whose `preset_id` is missing from `command_presets`; null when known. */
export const degradedNodeBrand = (db: StudioDb, node: AgentNode): string | null => {
  if (!node.preset_id || node.preset_id === 'custom' || db.getPreset(node.preset_id)) return null
  const brand = resolvePresetFallbackBrand(db.listPresets(), node.preset_id, {
    segmentBasePresetId: latestSegment(db.db, node.id)?.base_preset_id ?? null,
    startupCommand: node.startup_command,
  })
  return brand === node.preset_id ? null : brand
}

/**
 * Labels reach prompts, handoff files, banners, messages and history, so they never embed a raw
 * startup command (it may carry credentials). The command itself stays in the launch path.
 */
export const resolvePresetMetadata = (
  db: StudioDb,
  presets: CommandPreset[],
  presetId: string,
  startupCommand: string | null,
  fallbackNode?: Pick<AgentNode, 'id' | 'preset_id' | 'startup_command'>
): PresetMetadata => {
  if (startupCommand?.trim()) {
    const inferred = inferPresetFromStartupCommand(presets, startupCommand)
    return {
      preset: inferred.preset,
      brand: inferred.brand,
      label: inferred.preset?.display_name ?? CUSTOM_COMMAND_LABEL,
    }
  }
  if (presetId && presetId !== 'custom') {
    try {
      const resolved = fallbackNode
        ? resolveNodePreset(db, fallbackNode, presets)
        : resolvePreset(db, presetId, presets)
      return {
        preset: resolved.preset,
        brand: resolved.capabilities?.brand ?? resolved.preset.id,
        label: resolved.preset.display_name,
      }
    } catch {
      // Fallback when preset was removed after node creation.
    }
  }
  return { preset: null, brand: presetId || 'custom', label: presetId || 'custom' }
}

/** An unchanged preset degrades gracefully; an explicitly requested target preset stays strict. */
export const nodePresetMetadata = (
  db: StudioDb,
  presets: CommandPreset[],
  node: AgentNode,
  presetId = node.preset_id,
  startupCommand = node.startup_command
): PresetMetadata =>
  resolvePresetMetadata(
    db,
    presets,
    presetId,
    startupCommand,
    presetId === node.preset_id ? node : undefined
  )
