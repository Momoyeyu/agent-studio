import type { NativeCommandStatus, NodeInteractionState } from '../shared/types.ts'

export interface NativeOutcome {
  status: Exclude<NativeCommandStatus, 'blocked'>
  reason: string | null
  side_effects: string[]
}

/**
 * Classifies a submitted command from explicit evidence only: lines that appeared after the
 * submission, and an interaction (picker or dialog) the kernel detected. Without evidence of an
 * outcome the command is only `sent`.
 */
export const classifyNativeOutcome = (
  _brand: string,
  _command: string,
  _evidence: readonly string[],
  interaction: NodeInteractionState | null
): NativeOutcome =>
  interaction
    ? { status: 'awaiting_input', reason: interaction.label, side_effects: [] }
    : { status: 'sent', reason: null, side_effects: [] }
