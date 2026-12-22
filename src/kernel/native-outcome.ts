import type { NativeCommandStatus, NodeInteractionState } from '../shared/types.ts'

export interface NativeOutcome {
  status: Exclude<NativeCommandStatus, 'blocked'>
  reason: string | null
  side_effects: string[]
}

interface BrandOutcomes {
  /** Explicit refusals, whatever the command. */
  rejected: RegExp[]
  /** Explicit confirmations, by command name. */
  applied?: Record<string, RegExp>
  /** On-screen cues of a picker the interaction detector may not have classified yet. */
  pickers?: Record<string, RegExp>
  /** Persistence the CLI reported, with a stable description. */
  side_effects?: Array<{ pattern: RegExp; effect: string }>
}

// Strings observed in the 0.9.0 study (v090-native/native-observations.md). Unknown CLIs only
// report pickers or `sent`: matching another CLI's wording could invent an outcome.
const OUTCOMES: Record<string, BrandOutcomes> = {
  claude: {
    rejected: [
      /\bUnknown (?:command|skill):?\s*\/?\S*/i,
      /\bInvalid effort level\b/i,
      /\bNot applied:/i,
      /\bwas blocked by an? \S+ hook\b/i,
    ],
    applied: { '/model': /\bSet model to\b/i, '/effort': /\bSet effort level to\b/i },
    side_effects: [
      {
        pattern: /\bsaved as your default\b/i,
        effect: 'Saved as the default for new Claude Code sessions.',
      },
    ],
  },
  codex: {
    rejected: [
      /\bUnrecognized command\b/i,
      /\bModel '[^']*' is unavailable\b/i,
      /\bUnexpected argument\b/i,
      /\bis disabled while a task is in progress\b/i,
    ],
  },
  kimi: {
    rejected: [/\bUnknown model alias\b/i, /\bNo models configured\b/i],
    pickers: { '/model': /\bAlt\+S\b|\bEnter to (?:save|confirm|select)\b/i },
  },
}

const firstMatch = (lines: readonly string[], pattern: RegExp): string | null =>
  lines.find((line) => pattern.test(line))?.trim() ?? null

/**
 * Classifies a submitted command from explicit evidence only: lines that appeared after the
 * submission, and an interaction (picker or dialog) the kernel detected. An explicit refusal wins,
 * then a pending choice, then an explicit confirmation; without any of them the command is only
 * `sent`. Side effects are reported only when the CLI itself said so.
 */
export const classifyNativeOutcome = (
  brand: string,
  command: string,
  evidence: readonly string[],
  interaction: NodeInteractionState | null
): NativeOutcome => {
  const rules = OUTCOMES[brand]
  const side_effects = (rules?.side_effects ?? [])
    .filter(({ pattern }) => evidence.some((line) => pattern.test(line)))
    .map(({ effect }) => effect)
  for (const pattern of rules?.rejected ?? []) {
    const line = firstMatch(evidence, pattern)
    if (line) return { status: 'rejected', reason: line, side_effects: [] }
  }
  if (interaction) return { status: 'awaiting_input', reason: interaction.label, side_effects }
  const picker = rules?.pickers?.[command]
  const pickerLine = picker ? firstMatch(evidence, picker) : null
  if (pickerLine) return { status: 'awaiting_input', reason: pickerLine, side_effects }
  const confirmation = rules?.applied?.[command]
  const applied = confirmation ? firstMatch(evidence, confirmation) : null
  if (applied) return { status: 'applied', reason: applied, side_effects }
  return { status: 'sent', reason: null, side_effects }
}
