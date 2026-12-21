import { detectBackgroundActivity, isClaudeWaitingStatus } from '../shared/background-activity.ts'
import type { PresetCapabilities } from '../shared/types.ts'
import { matchesPromptRegion } from './screen-activity.ts'

export const separateClaudeWaiting = (
  viewport: string,
  lines: string[],
  capabilities: PresetCapabilities | null | undefined
) => {
  if (capabilities?.brand !== 'claude' || !/\bWaiting\b/i.test(viewport)) return null
  const status = detectBackgroundActivity(viewport, capabilities)?.line
  const active = status !== undefined && isClaudeWaitingStatus(status)
  if (!active && !matchesPromptRegion(lines, capabilities)) return null
  const foreground: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (isClaudeWaitingStatus(line)) continue
    const next = lines[index + 1]?.trimStart()
    if (active && next) {
      const first = line.trimStart()
      if (first + next === status || `${first} ${next}` === status) {
        index += 1
        continue
      }
    }
    foreground.push(line)
  }
  return { active, foreground }
}
