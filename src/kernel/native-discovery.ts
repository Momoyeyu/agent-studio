import type { AgentNode } from '../shared/types.ts'
import type { StudioService } from './service.ts'

/** Launch facts read from the trusted public CLI's own help output. */
export interface TrustedHelpFacts {
  version: string | null
  /** Effort values the help lists for the launch effort flag, when it lists any. */
  effort_levels: string[] | null
}

export type PaletteObservation =
  | { names: string[]; evidence: string[] }
  | { blocked: string; evidence: string[] }

/**
 * Bounded, isolated `--help` read of the trusted public CLI for a brand, resolved by its bare
 * command name. Never a wrapper, alias, preset or custom startup command; the environment comes
 * from `auxiliaryProcessEnv`. Returns `null` when the CLI cannot be read.
 */
export const readTrustedHelp = async (_brand: string): Promise<TrustedHelpFacts | null> => null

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
