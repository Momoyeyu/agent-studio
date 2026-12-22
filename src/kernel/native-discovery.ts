import type { AgentNode, NativeCommandInfo } from '../shared/types.ts'
import type { StudioService } from './service.ts'

/** Launch facts read from the trusted public CLI's own help output and read-only catalogs. */
export interface TrustedHelpFacts {
  version: string | null
  /** Effort values the help lists for the launch effort flag, when it lists any. */
  effort_levels: string[] | null
  /** Per-model effort levels from a verified read-only, offline source. */
  models: Array<{ id: string; effort_levels: string[] }> | null
  /** Sources that could not be read, with the reason. */
  unavailable: Array<{ what: string; reason: string }>
}

/** A palette entry as the CLI showed it. */
export type ObservedCommand = Pick<NativeCommandInfo, 'name' | 'argument_hint' | 'description'>

/** Entries are valid only for the live process (`incarnation`) that showed them. */
export type PaletteObservation =
  | { incarnation: number; commands: ObservedCommand[]; evidence: string[] }
  | { blocked: string; evidence: string[] }

/**
 * Bounded, isolated `--help` read of the trusted public CLI for a brand, resolved by its bare
 * command name. Never a wrapper, alias, preset or custom startup command; the environment comes
 * from `auxiliaryProcessEnv`. Returns `null` when the CLI cannot be read.
 */
export const readTrustedHelp = async (_brand: string): Promise<TrustedHelpFacts | null> => null

/** The last verified per-model effort levels for a brand, or `null` when none were read. */
export const discoveredModels = (_brand: string): TrustedHelpFacts['models'] => null

/**
 * Explicit, guarded live observation of a node's command palette: type `/`, read the screen,
 * dismiss with Esc. Same guards as a native command; never answers a prompt or dialog.
 */
export const observeNativePalette = async (
  _service: StudioService,
  _node: AgentNode
): Promise<PaletteObservation> => ({
  blocked: 'Live command observation is not available in this build.',
  evidence: [],
})
