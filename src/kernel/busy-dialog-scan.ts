import { AGENT_SWARM_HEADER_LINE_RE, isBusyActivityLine } from './busy-chrome.ts'
import { ESC_INTERRUPT_RE, TIP_OR_TOOL_SUBLINE_RE } from './screen-activity.ts'

export const sliceBelowLastBusyLine = (nonEmpty: string[]): string[] => {
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (TIP_OR_TOOL_SUBLINE_RE.test(line)) continue
    if (
      AGENT_SWARM_HEADER_LINE_RE.test(line) ||
      isBusyActivityLine(line) ||
      ESC_INTERRUPT_RE.test(line)
    ) {
      return nonEmpty.slice(i + 1)
    }
  }
  return nonEmpty
}
