import { PANEL_TAB_BAR_RE, PANEL_TOP_RULE_RE } from './local-menu.ts'
import {
  ASSISTANT_PROSE_LINE_RE,
  BARE_INPUT_PROMPT_RE,
  type BottomRegion,
  CANCEL_HINT_RE,
  ESC_INTERRUPT_RE,
  findPersistentComposer,
  HORIZONTAL_BOX_BORDER_RE,
  HORIZONTAL_RULE_RE,
  isShellPromptLine,
  NUMBERED_CURSOR_RE,
  PICKER_BLOCKER_RE,
  PRIMARY_OPTION_CURSOR_RE,
  TOOL_ACTIVITY_LINE_RE,
} from './screen-activity.ts'

const MODAL_CHOOSER_BLOCKER = '交互确认弹窗'
const MODAL_SCAN_LINES = 16
const AUTH_CODE_PROMPT_RE = /\bPaste (?:the |your )?(?:authorization )?code\b/i

const isFooter = (line: string) =>
  PICKER_BLOCKER_RE.test(line) || CANCEL_HINT_RE.test(line) || AUTH_CODE_PROMPT_RE.test(line)

const isContent = (line: string) =>
  !ASSISTANT_PROSE_LINE_RE.test(line) &&
  !ESC_INTERRUPT_RE.test(line) &&
  !HORIZONTAL_RULE_RE.test(line) &&
  !HORIZONTAL_BOX_BORDER_RE.test(line)

// Footer hints from a previous command stop applying at the next input row.
// ❯ and › are also selection cursors, so only an empty one is a boundary.
export const hasPromptBelowFooter = (lines: string[], footer: number): boolean =>
  lines
    .slice(footer + 1)
    .some(
      (line) =>
        isShellPromptLine(line) ||
        BARE_INPUT_PROMPT_RE.test(line) ||
        /^\s*(?:✨\s*)?>\s+\S/.test(line)
    )

// Use the same normalized viewport as the readiness decision. A CLI's prompt_ready
// regex alone cannot distinguish a plain ❯ option from the active composer.
export const unrecognizedModalBlocker = (
  lines: string[],
  region: BottomRegion,
  hasPromptRegion: boolean
): string | null => {
  if (!lines.length || region.composerTop >= 0 || findPersistentComposer(lines)) return null
  const tail = lines.slice(-MODAL_SCAN_LINES)
  const menuCursor = tail.some(
    (line) =>
      (NUMBERED_CURSOR_RE.test(line) || PRIMARY_OPTION_CURSOR_RE.test(line)) &&
      !TOOL_ACTIVITY_LINE_RE.test(line)
  )
  if (hasPromptRegion && !menuCursor) return null

  // Inspect consecutive physical lines together for wrapped key hints. Never
  // join assistant prose or bridge a panel divider to invent a footer.
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i] ?? ''
    const next = tail[i + 1]
    if (PANEL_TOP_RULE_RE.test(line) && PANEL_TAB_BAR_RE.test(next ?? ''))
      return MODAL_CHOOSER_BLOCKER
    if (!isContent(line)) continue
    const direct =
      isFooter(line) || (NUMBERED_CURSOR_RE.test(line) && !TOOL_ACTIVITY_LINE_RE.test(line))
    if (direct) return hasPromptBelowFooter(tail, i) ? null : MODAL_CHOOSER_BLOCKER
    if (next && isContent(next) && isFooter(`${line} ${next.trimStart()}`)) {
      return hasPromptBelowFooter(tail, i + 1) ? null : MODAL_CHOOSER_BLOCKER
    }
  }
  return null
}
