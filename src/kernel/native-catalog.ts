import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type {
  AgentNode,
  NativeCatalog,
  NativeCatalogInput,
  NativeCommandInfo,
  NativeLaunchControl,
} from '../shared/types.ts'
import { observeNativePalette, readTrustedHelp } from './native-discovery.ts'
import {
  knownEffortLevels,
  nativeCapabilitiesFor,
  presetBrand,
  rememberEffortLevels,
} from './native-launch.ts'
import type { StudioService } from './service.ts'

/** Command names a guarded live observation saw on a node's palette, kept for that process. */
const observedByNode = new Map<string, { names: Set<string>; observedAt: number }>()

export const rememberObservedCommands = (nodeId: string, names: readonly string[]): void => {
  observedByNode.set(nodeId, { names: new Set(names), observedAt: Date.now() })
}

export const observedCommandNames = (nodeId: string): ReadonlySet<string> =>
  observedByNode.get(nodeId)?.names ?? new Set()

export const forgetObservedCommands = (nodeId: string): void => {
  observedByNode.delete(nodeId)
}

const effortControl = (brand: string, model: string | null): NativeLaunchControl | null => {
  const effort = nativeCapabilitiesFor(brand)?.effort
  if (!effort) return null
  const values = knownEffortLevels(brand, model)
  return {
    syntax: effort.key ? `${effort.flag} ${effort.key}=<level>` : `${effort.flag} <level>`,
    values: values ? [...values] : null,
    source: values ? 'help' : 'capability',
  }
}

const swarmControl = (brand: string): NativeLaunchControl | null => {
  const swarm = nativeCapabilitiesFor(brand)?.swarm
  if (!swarm) return null
  const assignments = (env: Record<string, string>) =>
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ')
  return {
    syntax: `launch environment ${assignments(swarm.on)} (on) / ${assignments(swarm.off)} (off)`,
    values: ['on', 'off'],
    source: 'capability',
  }
}

const catalogCommands = (brand: string, nodeId: string): NativeCommandInfo[] => {
  const native = nativeCapabilitiesFor(brand)
  const persistence = new Map(native?.persistent_commands?.map((item) => [item.name, item.effect]))
  const known: NativeCommandInfo[] = (native?.commands ?? []).map((command) => ({
    name: command.name,
    argument_hint: command.argument_hint ?? null,
    description: command.description,
    origin: 'capability',
    persistence: persistence.get(command.name) ?? null,
  }))
  const listed = new Set(known.map((command) => command.name))
  const observed = [...observedCommandNames(nodeId)]
    .filter((name) => !listed.has(name))
    .map(
      (name): NativeCommandInfo => ({
        name,
        argument_hint: null,
        description: null,
        origin: 'observed',
        persistence: persistence.get(name) ?? null,
      })
    )
  return [...known, ...observed]
}

/**
 * The node's native controls: launch options and known commands from the capability table, the
 * trusted CLI help when refreshed, and names from an explicit live observation. Every entry says
 * where it came from; gaps are listed as unavailable instead of being guessed.
 */
export const buildNativeCatalog = async (
  service: StudioService,
  node: AgentNode,
  input: Pick<NativeCatalogInput, 'refresh' | 'observe'>
): Promise<NativeCatalog> => {
  const brand = presetBrand(service.db.listPresets(), node.preset_id)
  const unavailable: NativeCatalog['unavailable'] = []
  if (input.refresh) {
    const help = await readTrustedHelp(brand)
    if (help?.effort_levels?.length) rememberEffortLevels(brand, null, help.effort_levels)
    if (!help)
      unavailable.push({ what: 'CLI help', reason: 'The trusted CLI help could not be read.' })
  }
  if (input.observe) {
    const observation = await observeNativePalette(service, node)
    if ('names' in observation) rememberObservedCommands(node.id, observation.names)
    else unavailable.push({ what: 'live command list', reason: observation.blocked })
  } else if (!observedByNode.has(node.id)) {
    unavailable.push({
      what: 'live command list',
      reason: 'Not observed yet; `studio commands <target> --observe` reads the CLI palette.',
    })
  }
  if (node.startup_command?.trim()) {
    unavailable.push({
      what: 'launch options',
      reason: 'A custom startup command keeps its own flags.',
    })
  }
  const capabilities = PUBLIC_CLI_CAPABILITIES[brand]
  return {
    node_id: node.id,
    brand,
    launch_state: { model: node.model, effort: node.effort ?? null, swarm: node.swarm ?? null },
    launch: {
      model: capabilities?.model_args
        ? {
            syntax: capabilities.model_args('<model>').join(' '),
            values: null,
            source: 'capability',
          }
        : null,
      effort: effortControl(brand, node.model),
      swarm: swarmControl(brand),
    },
    commands: catalogCommands(brand, node.id),
    models: null,
    unknown_command: nativeCapabilitiesFor(brand)?.unknown_command ?? 'unknown',
    unavailable,
    observed_at: Date.now(),
  }
}
