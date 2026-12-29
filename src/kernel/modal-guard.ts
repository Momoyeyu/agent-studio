import { PANEL_TAB_BAR_RE, PANEL_TOP_RULE_RE } from './local-menu.ts'
import {
  ASSISTANT_PROSE_LINE_RE,
  CANCEL_HINT_RE,
  ESC_INTERRUPT_RE,
  findPersistentComposer,
  NUMBERED_CURSOR_RE,
  normalizeScreenLines,
  PICKER_BLOCKER_RE,
  TOOL_ACTIVITY_LINE_RE,
} from './screen-activity.ts'

const MODAL_CHOOSER_BLOCKER = '交互确认弹窗'
const MODAL_SCAN_LINES = 16
const AUTH_CODE_PROMPT_RE = /\bPaste (?:the |your )?(?:authorization )?code\b/i

const isChooserChromeLine = (line: string): boolean => {
  if (ASSISTANT_PROSE_LINE_RE.test(line) || ESC_INTERRUPT_RE.test(line)) return false
  if (NUMBERED_CURSOR_RE.test(line) && !TOOL_ACTIVITY_LINE_RE.test(line)) return true
  return PICKER_BLOCKER_RE.test(line) || CANCEL_HINT_RE.test(line) || AUTH_CODE_PROMPT_RE.test(line)
}

const hasTabbedPanelHeader = (lines: string[]): boolean =>
  lines.some((line, i) => PANEL_TOP_RULE_RE.test(line) && PANEL_TAB_BAR_RE.test(lines[i + 1] ?? ''))

// Fail-closed backstop before pasting into the PTY: a chooser or full-screen panel that replaced
// the composer must never receive paste + Enter even if analyzeInputScreen missed its wording.
// Any visible composer (idle, or busy Enter-to-queue in Claude/Kimi) passes untouched.
export const unrecognizedModalBlocker = (
  viewport: string,
  hasPromptRegion: boolean
): string | null => {
  if (hasPromptRegion || !viewport.trim()) return null
  const lines = normalizeScreenLines(viewport, { preRendered: true })
  if (findPersistentComposer(lines)) return null
  const tail = lines.slice(-MODAL_SCAN_LINES)
  return tail.some(isChooserChromeLine) || hasTabbedPanelHeader(lines)
    ? MODAL_CHOOSER_BLOCKER
    : null
}
