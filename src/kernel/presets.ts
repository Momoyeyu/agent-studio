import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  PermissionMode,
  PresetCapabilities,
  ResolvedLaunch,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'

export { splitCommandLine } from '../shared/presets.ts'

export const presetLaunchString = (preset: CommandPreset): string =>
  [preset.command, ...preset.args].join(' ')

export const resolvePreset = (
  db: StudioDb,
  ref: string
): { preset: CommandPreset; capabilities: PresetCapabilities | null } => {
  const needle = ref.trim()
  const lower = needle.toLowerCase()
  const presets = db.listPresets()
  const preset =
    presets.find((p) => p.id.toLowerCase() === lower) ??
    presets.find((p) => p.display_name.toLowerCase() === lower) ??
    presets.find((p) => presetLaunchString(p).toLowerCase() === lower)
  if (!preset) {
    const available = presets.map((p) => `${p.id} (${presetLaunchString(p)})`).join(', ')
    throw new Error(`Unknown preset "${ref}". Available presets: ${available}`)
  }
  const capabilityRootId = preset.base_preset_id ?? preset.id
  const capabilities = PUBLIC_CLI_CAPABILITIES[capabilityRootId] ?? null
  return { preset, capabilities }
}

const appendMissing = (base: string[], extra: string[]): string[] => {
  const seen = new Set(base)
  const added: string[] = []
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i]!
    const takesValue =
      token.startsWith('--') &&
      !token.includes('=') &&
      i + 1 < extra.length &&
      !extra[i + 1]!.startsWith('-')
    if (!seen.has(token)) {
      added.push(token)
      seen.add(token)
      if (takesValue) {
        const value = extra[++i]!
        added.push(value)
      }
    } else if (takesValue) {
      i++
    }
  }
  return base.concat(added)
}

const hasResumeArgs = (args: string[]): boolean =>
  args.some((arg) =>
    ['resume', '--resume', '-r', '--continue', '-c', '--session', '-S', '--conversation'].includes(
      arg
    )
  )

export const buildNodeLaunch = (
  db: StudioDb,
  node: Pick<AgentNode, 'preset_id' | 'model' | 'mode' | 'session_id'>,
  options: { resume?: boolean } = {}
): ResolvedLaunch => {
  const { preset, capabilities } = resolvePreset(db, node.preset_id)
  let args = [...preset.args]
  const mode: PermissionMode = node.mode ?? 'default'
  if (capabilities && mode !== 'default') {
    const modeArgs =
      capabilities.permission_modes?.find((opt) => opt.id === mode)?.args ??
      (mode === 'full-access'
        ? capabilities.mode_args?.full_access
        : mode === 'auto'
          ? capabilities.mode_args?.auto
          : undefined)
    if (modeArgs?.length) args = appendMissing(args, modeArgs)
  }
  if (capabilities && node.model && capabilities.model_args) {
    args = appendMissing(args, capabilities.model_args(node.model))
  }
  if (
    options.resume !== false &&
    node.session_id &&
    capabilities?.resume_args &&
    !hasResumeArgs(args)
  ) {
    args = [...args, ...capabilities.resume_args(node.session_id)]
  }
  return {
    command: preset.command,
    args,
    env: { ...preset.env },
    brand: capabilities?.brand ?? preset.id,
    capabilities,
  }
}
