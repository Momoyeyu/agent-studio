import type { AgentNode, CommandPreset } from '../shared/types.ts'
import type { CliAvailability } from './cli-availability.ts'
import type { StudioDb } from './db.ts'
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
