import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type {
  AgentNode,
  NativeCatalog,
  NativeCatalogInput,
  NativeCommandInfo,
  NativeLaunchControl,
} from '../shared/types.ts'
import { discoveredModels, readTrustedHelp } from './native-discovery.ts'
import { knownEffortLevels, nativeCapabilitiesFor } from './native-launch.ts'
import { type ObservedCommand, observeNativePalette } from './native-observe.ts'
import { nodePresetBrand } from './preset-resolution.ts'
import type { StudioService } from './service.ts'

/** Palette entries a guarded live observation saw, bound to the live process that showed them. */
const observedByNode = new Map<string, { incarnation: number; commands: ObservedCommand[] }>()

export const rememberObservedCommands = (
  nodeId: string,
  incarnation: number,
  commands: readonly ObservedCommand[]
): void => {
  observedByNode.set(nodeId, { incarnation, commands: [...commands] })
}

/** Observed entries for the node's current process; a restart or handoff invalidates them. */
export const observedCommands = (service: StudioService, nodeId: string): ObservedCommand[] => {
  const live = service.pty.liveNodes.get(nodeId)
  const entry = observedByNode.get(nodeId)
  return live && entry?.incarnation === live.incarnation ? entry.commands : []
}

const effortControl = (brand: string, model: string | null): NativeLaunchControl | null => {
  const effort = nativeCapabilitiesFor(brand)?.effort
  if (!effort) return null
  const values = knownEffortLevels(brand, model)
  const discoveredBy = effort.key ? 'catalog' : 'help'
  return {
    syntax: effort.key ? `${effort.flag} ${effort.key}=<level>` : `${effort.flag} <level>`,
    values: values ? [...values] : null,
    source: values ? discoveredBy : 'capability',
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

const catalogCommands = (
  brand: string,
  observed: readonly ObservedCommand[]
): NativeCommandInfo[] => {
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
  const extra = observed
    .filter((command) => !listed.has(command.name))
    .map(
      (command): NativeCommandInfo => ({
        ...command,
        origin: 'observed',
        persistence: persistence.get(command.name) ?? null,
      })
    )
  return [...known, ...extra]
}

/**
 * The node's native controls: launch options and known commands from the capability table, the
 * trusted CLI help when refreshed, and names from an explicit live observation. Every entry says
 * where it came from; gaps are listed as unavailable instead of being guessed.
 */
export const buildNativeCatalog = async (
  service: StudioService,
  node: AgentNode,
  input: Pick<NativeCatalogInput, 'refresh' | 'observe'> & { isAuthorized?: () => boolean }
): Promise<NativeCatalog> => {
  const brand = nodePresetBrand(service.db, node)
  const unavailable: NativeCatalog['unavailable'] = []
  if (input.refresh) {
    const help = await readTrustedHelp(brand, { refresh: true })
    if (help) unavailable.push(...help.unavailable)
    else unavailable.push({ what: 'CLI help', reason: 'The trusted CLI help could not be read.' })
  }
  if (input.observe) {
    const observation = await observeNativePalette(service, node, input.isAuthorized)
    if ('commands' in observation) {
      rememberObservedCommands(node.id, observation.incarnation, observation.commands)
    } else unavailable.push({ what: 'live command list', reason: observation.blocked })
  }
  const observed = observedCommands(service, node.id)
  if (!input.observe && observed.length === 0) {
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
    commands: catalogCommands(brand, observed),
    models: discoveredModels(brand),
    unknown_command: nativeCapabilitiesFor(brand)?.unknown_command ?? 'unknown',
    unavailable,
    observed_at: Date.now(),
  }
}
