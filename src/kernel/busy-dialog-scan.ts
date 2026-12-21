import { AGENT_SWARM_HEADER_LINE_RE } from './busy-chrome.ts'
import {
  ACTIVE_PROGRESS_LINE_RE,
  BRAILLE_SPINNER_LINE_RE,
  BUSY_VERB_LINE_RE,
  ESC_INTERRUPT_RE,
  KIMI_QUEUE_FOOTER_RE,
  MOON_SPINNER_LINE_RE,
  TIP_OR_TOOL_SUBLINE_RE,
} from './screen-activity.ts'

// Approval/trust dialogs can appear below the last busy spinner frame while the CLI still counts
// as busy. Return only the lines strictly below that frame so dialog detection can inspect them.
// Dialog footers ("Esc to cancel") are intentionally excluded; only spinner/interrupt cues count.
export const sliceBelowLastBusyLine = (nonEmpty: string[]): string[] => {
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (TIP_OR_TOOL_SUBLINE_RE.test(line)) continue
    if (
      AGENT_SWARM_HEADER_LINE_RE.test(line) ||
      BRAILLE_SPINNER_LINE_RE.test(line) ||
      MOON_SPINNER_LINE_RE.test(line) ||
      ACTIVE_PROGRESS_LINE_RE.test(line) ||
      BUSY_VERB_LINE_RE.test(line) ||
      KIMI_QUEUE_FOOTER_RE.test(line) ||
      ESC_INTERRUPT_RE.test(line)
    ) {
      return nonEmpty.slice(i + 1)
    }
  }
  return nonEmpty
}
