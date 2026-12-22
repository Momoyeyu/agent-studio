import type { NativeCommandStatus, NodeInteractionState } from '../shared/types.ts'
import { ESC_TO_CANCEL_RE, NUMBERED_CURSOR_RE, PICKER_BLOCKER_RE } from './screen-patterns.ts'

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
  /** Brand-specific picker cues, in addition to the generic picker screen. */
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
    pickers: { '/model': /\bAlt\+S\b|\bEnter to save\b/i },
  },
}

const firstMatch = (lines: readonly string[], pattern: RegExp): string | null =>
  lines.find((line) => pattern.test(line))?.trim() ?? null

const SELECT_TITLE_RE = /^\s*(?:[│┃]\s*)?(?:Select|Choose)\b/i

/**
 * A picker on screen, such as Codex's "Select Model and Effort" menu. The input analyzer treats
 * these as a local menu without raising an interaction, so the new lines are checked with the
 * same patterns: a confirm footer, or numbered cursor rows under a cancel hint or a title.
 */
const isPickerScreen = (lines: readonly string[]): boolean =>
  lines.some((line) => PICKER_BLOCKER_RE.test(line)) ||
  (lines.some((line) => NUMBERED_CURSOR_RE.test(line)) &&
    lines.some((line) => ESC_TO_CANCEL_RE.test(line) || SELECT_TITLE_RE.test(line)))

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
  if (isPickerScreen(evidence) || (picker && firstMatch(evidence, picker))) {
    return { status: 'awaiting_input', reason: 'picker', side_effects }
  }
  const confirmation = rules?.applied?.[command]
  const applied = confirmation ? firstMatch(evidence, confirmation) : null
  if (applied) return { status: 'applied', reason: applied, side_effects }
  return { status: 'sent', reason: null, side_effects }
}
