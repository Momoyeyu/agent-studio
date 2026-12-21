import type { AgentNode, CliInstallJob, CommandPreset } from '../shared/types.ts'
import { CliAvailability } from './cli-availability.ts'
import { CliInstaller, type CliInstallerDeps } from './cli-installer.ts'
import type { StudioDb } from './db.ts'
import { discoverUserPath } from './paths.ts'
import { resolvePreset } from './presets.ts'

export interface CliAvailabilityHost {
  db: StudioDb
  cliAvailability?: CliAvailability
  isClosed: () => boolean
  emitPresets: () => void
}

export const createCliAvailabilityHost = (
  db: StudioDb,
  cliAvailability: CliAvailability | undefined,
  lifecycle: { readonly isClosed: boolean; readonly isShuttingDown: boolean },
  emitPresets: () => void
): CliAvailabilityHost => ({
  db,
  cliAvailability,
  isClosed: () => lifecycle.isClosed || lifecycle.isShuttingDown,
  emitPresets,
})

export const decoratePresets = (
  cliAvailability: CliAvailability | undefined,
  presets: CommandPreset[]
): CommandPreset[] => (cliAvailability ? cliAvailability.decoratePresets(presets) : presets)

const readOpenPresets = (host: CliAvailabilityHost): CommandPreset[] =>
  host.isClosed() ? [] : host.db.listPresets()

export const listPresetsWithAvailability = async (
  host: CliAvailabilityHost,
  options: { refresh?: boolean } = {}
): Promise<CommandPreset[]> => {
  if (!host.cliAvailability || host.isClosed()) return host.db.listPresets()
  const { presets: decorated, changed } = await host.cliAvailability.refreshPresets(
    () => readOpenPresets(host),
    options
  )
  if (options.refresh && changed && !host.isClosed()) host.emitPresets()
  return decorated
}

// Non-blocking probe used after login PATH discovery and preset edits; returns true on change.
export const refreshPresetAvailability = async (host: CliAvailabilityHost): Promise<boolean> => {
  if (!host.cliAvailability || host.isClosed()) return false
  const { changed } = await host.cliAvailability.refreshPresets(() => readOpenPresets(host))
  return changed && !host.isClosed()
}

export const reprobePresetsInBackground = (host: CliAvailabilityHost): void => {
  if (!host.cliAvailability) return
  void refreshPresetAvailability(host)
    .then((changed) => {
      if (changed && !host.isClosed()) host.emitPresets()
    })
    .catch(() => undefined)
}

export const assertCliLaunchable = async (
  cliAvailability: CliAvailability | undefined,
  db: StudioDb,
  input: {
    presetId: string
    startupCommand: string | null
    presets: CommandPreset[]
    cwd?: string
  }
): Promise<void> => {
  if (!cliAvailability) return
  const preset = input.startupCommand
    ? (input.presets.find((p) => p.id === input.presetId) ?? null)
    : resolvePreset(db, input.presetId, input.presets).preset
  await cliAvailability.assertNodeCliInstalled({
    preset,
    startupCommand: input.startupCommand,
    presets: input.presets,
    cwd: input.cwd,
  })
}

// Pre-check before stopping a live node (restart / setNodeSession) so an uninstalled CLI never
// kills a healthy process just to fail the subsequent start.
export const assertExistingNodeCliLaunchable = (
  cliAvailability: CliAvailability | undefined,
  db: StudioDb,
  node: AgentNode
): Promise<void> =>
  assertCliLaunchable(cliAvailability, db, {
    presetId: node.preset_id,
    startupCommand: node.startup_command?.trim() || null,
    presets: db.listPresets(),
    cwd: node.cwd,
  })

export interface CliInstallerHost {
  db: StudioDb
  cliAvailability?: CliAvailability
  cliInstaller?: CliInstaller
  pty: { lifecycle: { readonly isClosed: boolean; readonly isShuttingDown: boolean } }
  listPresetsWithAvailability: (options?: { refresh?: boolean }) => Promise<CommandPreset[]>
}

const isHostClosed = (host: CliInstallerHost): boolean =>
  host.pty.lifecycle.isClosed || host.pty.lifecycle.isShuttingDown

export const createServiceCliInstaller = (input: {
  host: () => CliInstallerHost
  broadcast: (job: CliInstallJob) => void
  syncRuntime?: () => void
  overrides?: Partial<CliInstallerDeps>
}): CliInstaller =>
  new CliInstaller({
    getUserPath: (opts) => {
      const availability = input.host().cliAvailability
      return availability ? availability.getUserPath(opts) : Promise.resolve('')
    },
    refreshAvailability: async () => {
      const host = input.host()
      if (!host.cliAvailability || isHostClosed(host)) return null
      return host.listPresetsWithAvailability({ refresh: true })
    },
    isPresetInstalled: async (presetId) => {
      const host = input.host()
      if (!host.cliAvailability || isHostClosed(host)) return false
      const presets = host.db.listPresets()
      const { preset } = resolvePreset(host.db, presetId, presets)
      const result = await host.cliAvailability.getNodeCliAvailability({
        preset,
        presets,
        recordPresetStatus: false,
      })
      return result.installed
    },
    isClosed: () => isHostClosed(input.host()),
    broadcast: input.broadcast,
    ...(input.syncRuntime ? { syncRuntime: input.syncRuntime } : {}),
    ...input.overrides,
  })

// Bare `StudioService` instances (unit tests without kernel bootstrap) get a lazily created
// installer; the kernel always injects its own so `shutdown()` can dispose running installs.
const fallbackInstallers = new WeakMap<object, CliInstaller>()

export const resolveServiceCliInstaller = (
  host: CliInstallerHost,
  broadcast: (job: CliInstallJob) => void
): CliInstaller => {
  if (host.cliInstaller) return host.cliInstaller
  let installer = fallbackInstallers.get(host)
  if (!installer) {
    installer = createServiceCliInstaller({ host: () => host, broadcast })
    fallbackInstallers.set(host, installer)
  }
  return installer
}

export const createDefaultCliAvailability = (userPathPromise: Promise<string>): CliAvailability =>
  new CliAvailability({
    getUserPath: async (opts) => {
      if (!opts?.force) await userPathPromise
      return discoverUserPath(opts).catch(() => '')
    },
  })

// First local CLI availability probe once login PATH discovery settles; never blocks boot.
export const startInitialCliProbe = (input: {
  userPathPromise: Promise<string>
  lifecycle: { readonly isClosed: boolean; readonly isShuttingDown: boolean }
  service: { refreshPresetAvailability: () => Promise<boolean> }
  events: { presetsAvailability?: () => void }
}): void => {
  void input.userPathPromise
    .then(() => input.service.refreshPresetAvailability())
    .then((changed) => {
      if (changed && !input.lifecycle.isClosed && !input.lifecycle.isShuttingDown) {
        input.events.presetsAvailability?.()
      }
    })
    .catch(() => undefined)
}
