import { summarizeTerminalTail } from './ansi.ts'
import {
  ACTIVE_SPINNER_RE,
  ASSISTANT_PROSE_LINE_RE,
  hasLiveTurnChromeAboveComposer,
  INTERRUPTED_BOUNDARY_RE,
  isBusyActivityLine,
  isComposerAdjacentBusyLine,
  isLiveCancelSpinnerLine,
  isTurnBoundaryLine,
  recentActivityStart,
} from './busy-chrome.ts'
import {
  BARE_INPUT_PROMPT_RE,
  BOX_BOTTOM_BORDER_RE,
  BOX_TOP_BORDER_RE,
  BULLET_OPTION_CURSOR_RE,
  CANCEL_HINT_RE,
  COMPOSER_PROMPT_LINE_RE,
  ESC_INTERRUPT_RE,
  ESC_TO_CANCEL_RE,
  HORIZONTAL_BOX_BORDER_RE,
  HORIZONTAL_RULE_RE,
  IDLE_HINT_RE,
  INTERRUPT_HINT_RE,
  MENU_OPTION_TEXT_RE,
  MIGRATION_BLOCKER_RE,
  NUMBERED_CURSOR_RE,
  OPTION_LIKE_LINE_RE,
  PERMISSION_BLOCKER_RE,
  PICKER_BLOCKER_RE,
  PRIMARY_OPTION_CURSOR_RE,
  QUESTION_CUE_RE,
  QUESTION_STRONG_RE,
  STATUS_MODEL_BAR_RE,
  TIP_OR_TOOL_SUBLINE_RE,
  TRUST_BLOCKER_RE,
} from './screen-patterns.ts'
import { isShellPromptLine, YES_NO_PROMPT_RE } from './shell-prompt.ts'

export {
  ACTIVE_SPINNER_RE,
  ASSISTANT_PROSE_LINE_RE,
  INTERRUPTED_BOUNDARY_RE,
} from './busy-chrome.ts'
export * from './screen-patterns.ts'
export { isShellPromptLine, YES_NO_PROMPT_RE } from './shell-prompt.ts'

export const normalizeScreenLines = (
  input: string,
  options: { preRendered?: boolean; lines?: number; maxBytes?: number } = {}
): string[] => {
  const rendered = options.preRendered
    ? input
    : summarizeTerminalTail(input, {
        lines: options.lines ?? 30,
        maxBytes: options.maxBytes ?? 8192,
      })
  const lines: string[] = []
  for (const raw of rendered.split('\n')) {
    const line = raw.trimEnd()
    if (line.length > 0) lines.push(line)
  }
  return lines
}

export const isBusyFooterHint = (line: string): boolean =>
  INTERRUPT_HINT_RE.test(line) && !ASSISTANT_PROSE_LINE_RE.test(line)

// A dismiss/exit hint belongs to a dialog (active at the bottom, or closed above the composer),
// whereas "esc to interrupt" / "Ctrl+C to interrupt" means the CLI is actively running.
export const isDismissedCancelHint = (line: string, index: number, composerTop: number): boolean =>
  (composerTop < 0 ? CANCEL_HINT_RE.test(line) : index < composerTop) &&
  !ESC_INTERRUPT_RE.test(line) &&
  !/ctrl\s*\+\s*c/i.test(line)

export const isDialogFooterLine = (line: string): boolean =>
  !ASSISTANT_PROSE_LINE_RE.test(line) &&
  !ESC_INTERRUPT_RE.test(line) &&
  !/ctrl\s*\+\s*c/i.test(line) &&
  (CANCEL_HINT_RE.test(line) ||
    ESC_TO_CANCEL_RE.test(line) ||
    PICKER_BLOCKER_RE.test(line) ||
    QUESTION_STRONG_RE.test(line))

const stripBoxRow = (line: string): string =>
  line
    .replace(/^\s*[│┃]\s*/, '')
    .replace(/\s*[│┃]\s*$/, '')
    .trim()

// Distinguish a boxed option menu without numbers/Esc footer ("❯ Yes, allow once" + "  No")
// from a multi-line composer draft ("❯ please hold on:" + "  1. first check...").
const looksLikeBoxedMenu = (nonEmpty: string[], topIdx: number, inner: string[]): boolean => {
  const firstText = stripBoxRow(inner[0] ?? '').replace(/^(?:✨\s*)?[>❯›]\s*/, '')
  const rows = inner.slice(1).map(stripBoxRow).filter(Boolean)
  const siblingCount = rows.filter((text) => MENU_OPTION_TEXT_RE.test(text)).length
  if (siblingCount >= 2 || (siblingCount >= 1 && MENU_OPTION_TEXT_RE.test(firstText))) return true
  if (rows.length === 0 || firstText.length === 0 || firstText.length >= 50) return false
  if (rows.some((text) => text.length >= 40 || /^\d+[.)]\s/.test(text))) return false
  const header = (nonEmpty[topIdx - 1] ?? '').trim()
  return (
    TRUST_BLOCKER_RE.test(header) || PERMISSION_BLOCKER_RE.test(header) || /[?？]\s*$/.test(header)
  )
}

// A persistent boxed composer (Claude v2 / Gemini / Codex input box) sits below the transcript
// with 0-4 status/footer lines underneath. Modal dialogs instead contain menu rows or end in an
// "Esc to cancel" / picker footer. Returns the box's top border index, or -1 for non-composers.
const matchBoxedComposerTop = (nonEmpty: string[], bottomIdx: number): number => {
  const bottomBorder = BOX_BOTTOM_BORDER_RE.exec(nonEmpty[bottomIdx] ?? '')
  if (!bottomBorder) return -1
  const lastIdx = nonEmpty.length - 1
  for (let i = bottomIdx + 1; i <= lastIdx; i += 1) {
    const footer = nonEmpty[i] ?? ''
    if (isDialogFooterLine(footer) || isBusyFooterHint(footer)) return -1
  }
  const minTop = Math.max(0, bottomIdx - 14)
  for (let topIdx = bottomIdx - 1; topIdx >= minTop; topIdx -= 1) {
    const topBorder = BOX_TOP_BORDER_RE.exec(nonEmpty[topIdx] ?? '')
    if (!topBorder) continue
    if (Math.abs(topBorder[0].trim().length - bottomBorder[0].trim().length) > 6) return -1
    const inner = nonEmpty.slice(topIdx + 1, bottomIdx)
    const first = inner[0] ?? ''
    if (!COMPOSER_PROMPT_LINE_RE.test(first) || NUMBERED_CURSOR_RE.test(first)) return -1
    if (
      inner
        .slice(1)
        .some((l) => PRIMARY_OPTION_CURSOR_RE.test(l) || BULLET_OPTION_CURSOR_RE.test(l)) ||
      looksLikeBoxedMenu(nonEmpty, topIdx, inner) ||
      inner.some(
        (l) => QUESTION_STRONG_RE.test(l) || PICKER_BLOCKER_RE.test(l) || ESC_TO_CANCEL_RE.test(l)
      )
    ) {
      return -1
    }
    return topIdx
  }
  return -1
}

export interface BottomRegion {
  composerTop: number
  composerBottom: number
  scanEnd: number
}

const findDialogCueAboveStatusBar = (nonEmpty: string[], statusIdx: number): number => {
  for (let i = statusIdx - 1; i >= Math.max(0, statusIdx - 3); i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (IDLE_HINT_RE.test(line)) continue
    if (
      BARE_INPUT_PROMPT_RE.test(line) ||
      INTERRUPTED_BOUNDARY_RE.test(line) ||
      HORIZONTAL_BOX_BORDER_RE.test(line)
    ) {
      return -1
    }
    if (isDialogFooterLine(line) || NUMBERED_CURSOR_RE.test(line)) return i
  }
  return -1
}

const hasCursorMenuBelow = (nonEmpty: string[], i: number): boolean =>
  nonEmpty.slice(i + 1).some((line) => NUMBERED_CURSOR_RE.test(line))

// Locate the persistent input region (composer / idle shortcut footer / shell prompt) so upward
// scans never mistake its box borders for dialog context or walk into scrollback above it.
// A status bar directly below a dialog footer does not hide that dialog: scanEnd skips the bar.
export const findBottomRegion = (nonEmpty: string[]): BottomRegion => {
  const lastIdx = nonEmpty.length - 1
  const none: BottomRegion = { composerTop: -1, composerBottom: -1, scanEnd: lastIdx }
  if (lastIdx < 0) return none
  if (isShellPromptLine(nonEmpty[lastIdx] ?? '')) {
    return { composerTop: lastIdx, composerBottom: lastIdx, scanEnd: lastIdx }
  }
  for (let i = lastIdx; i >= Math.max(0, lastIdx - 6); i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (isDialogFooterLine(line)) {
      return { composerTop: -1, composerBottom: -1, scanEnd: i }
    }
    // A cursor menu drawn below an input line/footer means that composer is stale (a dialog
    // replaced the bottom of the screen); scan the dialog instead of stopping at the composer.
    if (
      (BARE_INPUT_PROMPT_RE.test(line) || IDLE_HINT_RE.test(line)) &&
      hasCursorMenuBelow(nonEmpty, i)
    ) {
      return none
    }
    if (BARE_INPUT_PROMPT_RE.test(line) || INTERRUPTED_BOUNDARY_RE.test(line)) {
      return { composerTop: i, composerBottom: i, scanEnd: i }
    }
    const boxTop = matchBoxedComposerTop(nonEmpty, i)
    if (boxTop >= 0) return { composerTop: boxTop, composerBottom: i, scanEnd: boxTop }
    if (IDLE_HINT_RE.test(line)) {
      const dialogIdx = findDialogCueAboveStatusBar(nonEmpty, i)
      if (dialogIdx >= 0) return { composerTop: -1, composerBottom: -1, scanEnd: dialogIdx }
      if (BOX_BOTTOM_BORDER_RE.test(nonEmpty[i - 1] ?? '')) continue
      return { composerTop: i, composerBottom: i, scanEnd: i }
    }
    if (
      COMPOSER_PROMPT_LINE_RE.test(line) &&
      !NUMBERED_CURSOR_RE.test(line) &&
      (HORIZONTAL_RULE_RE.test(nonEmpty[i - 1] ?? '') ||
        HORIZONTAL_RULE_RE.test(nonEmpty[i + 1] ?? ''))
    ) {
      return { composerTop: i, composerBottom: i, scanEnd: i }
    }
  }
  return none
}

export interface PersistentComposer {
  top: number
  prompt: number
  bottom: number
}

const matchPersistentComposerAt = (
  nonEmpty: string[],
  bottom: number
): PersistentComposer | null => {
  const bottomBox = BOX_BOTTOM_BORDER_RE.exec(nonEmpty[bottom] ?? '')
  if (!bottomBox && !HORIZONTAL_RULE_RE.test(nonEmpty[bottom] ?? '')) return null
  for (let top = bottom - 2; top >= Math.max(0, bottom - 5); top -= 1) {
    const topLine = nonEmpty[top] ?? ''
    const topBox = BOX_TOP_BORDER_RE.exec(topLine)
    if (bottomBox) {
      if (!topBox || Math.abs((topBox[1] ?? '').length - (bottomBox[1] ?? '').length) > 6) continue
    } else if (!HORIZONTAL_RULE_RE.test(topLine)) {
      continue
    }
    const inner = nonEmpty.slice(top + 1, bottom)
    const first = inner[0] ?? ''
    if (!COMPOSER_PROMPT_LINE_RE.test(first) || NUMBERED_CURSOR_RE.test(first)) continue
    if (
      inner
        .slice(1)
        .some((l) => PRIMARY_OPTION_CURSOR_RE.test(l) || BULLET_OPTION_CURSOR_RE.test(l)) ||
      looksLikeBoxedMenu(nonEmpty, top, inner) ||
      inner.some((l) => isDialogFooterLine(l))
    ) {
      continue
    }
    return { top, prompt: top + 1, bottom }
  }
  return null
}

// Claude Code v2 keeps its persistent composer (`──── / > / ────` or boxed) below an open menu,
// with `? for shortcuts` or the menu's own key hints in the footer slot underneath it.
export const findPersistentComposer = (nonEmpty: string[]): PersistentComposer | null => {
  const lastIdx = nonEmpty.length - 1
  for (let bottom = lastIdx; bottom >= Math.max(2, lastIdx - 4); bottom -= 1) {
    const line = nonEmpty[bottom] ?? ''
    if (ACTIVE_SPINNER_RE.test(line) || ESC_INTERRUPT_RE.test(line)) return null
    const match = matchPersistentComposerAt(nonEmpty, bottom)
    if (match) return match
  }
  return null
}

const isInteractiveDialogWithCancelFooter = (nonEmpty: string[]): boolean => {
  for (const line of nonEmpty.slice(recentActivityStart(nonEmpty))) {
    if (isBusyActivityLine(line) || ESC_INTERRUPT_RE.test(line) || STATUS_MODEL_BAR_RE.test(line)) {
      return false
    }
    if (
      INTERRUPT_HINT_RE.test(line) &&
      !CANCEL_HINT_RE.test(line) &&
      !PICKER_BLOCKER_RE.test(line)
    ) {
      return false
    }
  }
  const lastIdx = nonEmpty.length - 1
  const sawCancelOrPicker = nonEmpty
    .slice(Math.max(0, lastIdx - 4), lastIdx + 1)
    .some((l) => CANCEL_HINT_RE.test(l) || PICKER_BLOCKER_RE.test(l))
  if (!sawCancelOrPicker) return false
  const windowLines = nonEmpty.slice(Math.max(0, lastIdx - 14), lastIdx + 1)
  if (!windowLines.some((l) => PRIMARY_OPTION_CURSOR_RE.test(l) || NUMBERED_CURSOR_RE.test(l))) {
    return false
  }
  return windowLines.some(
    (l) =>
      HORIZONTAL_BOX_BORDER_RE.test(l) ||
      PICKER_BLOCKER_RE.test(l) ||
      TRUST_BLOCKER_RE.test(l) ||
      PERMISSION_BLOCKER_RE.test(l) ||
      MIGRATION_BLOCKER_RE.test(l) ||
      QUESTION_CUE_RE.test(l) ||
      YES_NO_PROMPT_RE.test(l) ||
      (OPTION_LIKE_LINE_RE.test(l) && !TIP_OR_TOOL_SUBLINE_RE.test(l))
  )
}

// Search above the composer for live interrupt chrome, including past 12 output rows.
// Tool quotes and cues from earlier turns do not count.
const hasLiveInterruptAboveComposer = (nonEmpty: string[], composerTop: number): boolean => {
  if (composerTop < 0 || isShellPromptLine(nonEmpty[composerTop] ?? '')) return false
  // Kimi/Gemini/Qwen draw live busy chrome (spinner or Kimi queue footer) directly above the
  // composer box, even when a tall multi-line draft pushes it past the 12-line busy window.
  const above = nonEmpty[composerTop - 1] ?? ''
  if (BOX_TOP_BORDER_RE.test(nonEmpty[composerTop] ?? '') && isComposerAdjacentBusyLine(above)) {
    return true
  }
  for (let i = composerTop - 1; i >= 0; i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (TIP_OR_TOOL_SUBLINE_RE.test(line)) continue
    if (ESC_INTERRUPT_RE.test(line) || isLiveCancelSpinnerLine(line)) return true
    if (isTurnBoundaryLine(line)) break
  }
  return false
}

export const hasActiveFooterHint = (lines: string[], composerTop: number): boolean => {
  for (let i = recentActivityStart(lines); i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (TIP_OR_TOOL_SUBLINE_RE.test(line)) continue
    if (isBusyFooterHint(line) && !isDismissedCancelHint(line, i, composerTop)) return true
  }
  return false
}

export const isAgentBusyLines = (
  nonEmpty: string[],
  region = findBottomRegion(nonEmpty)
): boolean => {
  const { composerTop, composerBottom } = region
  if (hasLiveInterruptAboveComposer(nonEmpty, composerTop)) return true
  if (hasLiveTurnChromeAboveComposer(nonEmpty, composerTop, composerBottom)) return true
  let sawInterruptHint = false
  for (let i = recentActivityStart(nonEmpty); i < nonEmpty.length; i += 1) {
    const line = nonEmpty[i] ?? ''
    if (TIP_OR_TOOL_SUBLINE_RE.test(line)) continue
    if (
      isBusyActivityLine(line) ||
      (!ASSISTANT_PROSE_LINE_RE.test(line) && ESC_INTERRUPT_RE.test(line))
    ) {
      return true
    }
    if (isBusyFooterHint(line) && !isDismissedCancelHint(line, i, composerTop)) {
      sawInterruptHint = true
    }
  }
  return sawInterruptHint ? !isInteractiveDialogWithCancelFooter(nonEmpty) : false
}

export const isAgentBusyScreen = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): boolean =>
  isAgentBusyLines(
    normalizeScreenLines(screenOrRaw, {
      preRendered: options.preRendered,
      lines: 30,
      maxBytes: 8192,
    })
  )

const GENERIC_CLI_PROMPT_RE = /(?:^|\n)\s*[❯›➜λ](?:[\s ]|$)/

const isEmptyBoxedComposer = (
  nonEmpty: string[],
  composerTop: number,
  composerBottom: number
): boolean => {
  if (composerBottom - composerTop !== 2) return false
  const first = nonEmpty[composerTop + 1] ?? ''
  if (!COMPOSER_PROMPT_LINE_RE.test(first)) return false
  const draft = first
    .replace(/^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›]\s*/, '')
    .replace(/\s*[│┃]\s*$/, '')
    .trim()
  return draft.length === 0
}

export const matchesPromptRegion = (
  nonEmpty: string[],
  capabilities: { prompt_ready?: RegExp } | null | undefined,
  region?: BottomRegion
): boolean => {
  if (capabilities?.prompt_ready?.test(nonEmpty.slice(-15).join('\n'))) return true
  const { composerTop, composerBottom } = region ?? findBottomRegion(nonEmpty)
  if (composerTop >= 0) {
    const topLine = nonEmpty[composerTop] ?? ''
    if (
      BARE_INPUT_PROMPT_RE.test(topLine) ||
      (IDLE_HINT_RE.test(topLine) && BARE_INPUT_PROMPT_RE.test(nonEmpty[composerTop - 1] ?? '')) ||
      isEmptyBoxedComposer(nonEmpty, composerTop, composerBottom)
    ) {
      return true
    }
  }
  if (GENERIC_CLI_PROMPT_RE.test(nonEmpty.slice(-3).join('\n'))) return true
  return isShellPromptLine(nonEmpty[nonEmpty.length - 1] ?? '')
}
