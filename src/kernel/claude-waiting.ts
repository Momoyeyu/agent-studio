import { detectBackgroundActivity, isClaudeWaitingStatus } from '../shared/background-activity.ts'
import type { PresetCapabilities } from '../shared/types.ts'

// Use the background detector's composer boundary and wrap checks before ignoring the exact
// waiting row for foreground input. Other work and dialogs on this viewport still count.
export const withoutClaudeWaitingRows = (
  viewport: string,
  lines: string[],
  capabilities: PresetCapabilities | null | undefined
): string[] | null => {
  if (capabilities?.brand !== 'claude' || !/\bWaiting\b/i.test(viewport)) return null
  const waiting = detectBackgroundActivity(viewport, capabilities)?.line
  if (!waiting || !isClaudeWaitingStatus(waiting)) return null
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const first = (lines[i] ?? '').trim()
    if (first === waiting) return lines.toSpliced(i, 1)
    const second = lines[i + 1]?.trimStart()
    if (second && (`${first}${second}` === waiting || `${first} ${second}` === waiting)) {
      return lines.toSpliced(i, 2)
    }
  }
  return null
}
