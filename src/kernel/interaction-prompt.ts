import type { NodeInteractionKind, PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'
import {
  ACTIVE_PROGRESS_LINE_RE,
  BRAILLE_SPINNER_LINE_RE,
  recentActivityStart,
} from './busy-chrome.ts'
import { sliceBelowLastBusyLine } from './busy-dialog-scan.ts'
import { separateClaudeWaiting } from './claude-waiting.ts'
import { INTERACTION_LABELS, type InteractivePromptMatch } from './interaction-labels.ts'
import { hasComposerAutocomplete, hasLocalSettingsMenu } from './local-menu.ts'
import {
  ACTIVE_SPINNER_RE,
  ASSISTANT_PROSE_LINE_RE,
  BARE_INPUT_PROMPT_RE,
  BOX_BORDER_RE,
  BOXED_COMPOSER_LINE_RE,
  BULLET_OPTION_CURSOR_RE,
  COMPOSER_LINE_RE,
  ESC_INTERRUPT_RE,
  ESC_TO_CANCEL_RE,
  findBottomRegion,
  findPersistentComposer,
  HORIZONTAL_BOX_BORDER_RE,
  HORIZONTAL_RULE_RE,
  IDLE_HINT_RE,
  INTERRUPTED_BOUNDARY_RE,
  isAgentBusyLines,
  isBusyFooterHint,
  isDismissedCancelHint,
  isShellPromptLine,
  LOGIN_BLOCKER_RE,
  MIGRATION_BLOCKER_RE,
  matchesPromptRegion,
  NUMBERED_CURSOR_RE,
  normalizeScreenLines,
  OPTION_LIKE_LINE_RE,
  PERMISSION_BLOCKER_RE,
  PICKER_BLOCKER_RE,
  PRIMARY_OPTION_CURSOR_RE,
  QUESTION_CUE_RE,
  QUESTION_STRONG_RE,
  STATUS_MODEL_BAR_RE,
  STUDIO_MESSAGE_BOUNDARY_RE,
  TIP_OR_TOOL_SUBLINE_RE,
  TOOL_ACTIVITY_LINE_RE,
  TRUST_BLOCKER_RE,
  YES_NO_PROMPT_RE,
} from './screen-activity.ts'

export { isAgentBusyScreen, normalizeScreenLines } from './screen-activity.ts'

const QUESTION_HEADER_RE = /^\s*(?:[│┃]\s*)?[?？]\s+\S.*[?？]\s*(?:[│┃]\s*)?$/
const COMMAND_ECHO_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?>\s*\/\S/
const DECISION_OPTION_ROW_RE =
  /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?(?:\d+[.)]\s+)?(?:Yes\b|No\b|Option\b|Other\b|Continue\b|Cancel\b|Allow\b|Accept\b|Decline\b|Approve\b|Reject\b|Deny\b|Skip\b|Trust\b|Update\b|Type something|Sign in\b|Log in\b)/i

const hasExplicitInteractiveCue = (line: string): boolean =>
  HORIZONTAL_BOX_BORDER_RE.test(line) ||
  PRIMARY_OPTION_CURSOR_RE.test(line) ||
  NUMBERED_CURSOR_RE.test(line) ||
  PICKER_BLOCKER_RE.test(line) ||
  QUESTION_STRONG_RE.test(line)

interface DialogScan {
  sawDialogCue: boolean
  sawStrongDialogCue: boolean
  sawPickerCue: boolean
  sawSiblingOption: boolean
  sawActiveExecutionAbove: boolean
  bestBareYesNo: boolean
  shortNumberedOptions: number
  decisionOptions: number
  menuCursorIndex: number
  best: { kind: NodeInteractionKind; priority: number; index: number } | null
}

const considerPrompt = (
  scan: DialogScan,
  kind: NodeInteractionKind,
  priority: number,
  index: number,
  bareYesNo = false
) => {
  if (!scan.best || priority > scan.best.priority) {
    scan.best = { kind, priority, index }
    scan.bestBareYesNo = bareYesNo
  }
}

const isTurnBoundaryLine = (line: string): boolean =>
  STUDIO_MESSAGE_BOUNDARY_RE.test(line) ||
  IDLE_HINT_RE.test(line) ||
  INTERRUPTED_BOUNDARY_RE.test(line) ||
  BARE_INPUT_PROMPT_RE.test(line) ||
  COMMAND_ECHO_RE.test(line)

const isHardScanBoundary = (line: string, scan: DialogScan): boolean => {
  if (ACTIVE_SPINNER_RE.test(line) || ESC_INTERRUPT_RE.test(line)) {
    if (
      BRAILLE_SPINNER_LINE_RE.test(line) ||
      ACTIVE_PROGRESS_LINE_RE.test(line) ||
      ESC_INTERRUPT_RE.test(line)
    ) {
      scan.sawActiveExecutionAbove = true
    }
    return true
  }
  return isTurnBoundaryLine(line)
}

const noteBoxBorder = (line: string, depth: number, scan: DialogScan): void => {
  if (HORIZONTAL_BOX_BORDER_RE.test(line)) {
    if (depth <= 14) {
      scan.sawDialogCue = true
      scan.sawStrongDialogCue = true
    }
  } else if (
    scan.sawStrongDialogCue &&
    BOX_BORDER_RE.test(line) &&
    !TIP_OR_TOOL_SUBLINE_RE.test(line) &&
    depth <= 14
  ) {
    scan.sawDialogCue = true
  }
}

const isComposerBoundary = (
  recent: string[],
  i: number,
  depth: number,
  scan: DialogScan
): boolean => {
  const line = recent[i] ?? ''
  const below = recent[i + 1] ?? ''
  const above = recent[i - 1] ?? ''
  if (depth <= 3 && isShellPromptLine(line)) return true
  if (/^\s*>\s+\S/.test(line)) {
    return HORIZONTAL_RULE_RE.test(below) || HORIZONTAL_RULE_RE.test(above) || depth <= 2
  }
  if (!COMPOSER_LINE_RE.test(line) || NUMBERED_CURSOR_RE.test(line) || scan.menuCursorIndex >= 0) {
    return false
  }
  const optionText = line.replace(/^\s*(?:[│┃]\s*)?(?:✨\s*)?[❯›➤>]\s+/, '')
  return (
    HORIZONTAL_RULE_RE.test(below) ||
    HORIZONTAL_RULE_RE.test(above) ||
    (!scan.sawPickerCue &&
      !scan.sawSiblingOption &&
      (BOXED_COMPOSER_LINE_RE.test(line) ||
        BOX_BORDER_RE.test(below) ||
        BOX_BORDER_RE.test(above))) ||
    (!scan.sawDialogCue && !scan.sawSiblingOption && !OPTION_LIKE_LINE_RE.test(optionText))
  )
}

const hasDialogContextAbove = (recent: string[], i: number, minIndex: number): boolean =>
  recent
    .slice(Math.max(minIndex, i - 14), i)
    .some(
      (l) =>
        hasExplicitInteractiveCue(l) ||
        TRUST_BLOCKER_RE.test(l) ||
        PERMISSION_BLOCKER_RE.test(l) ||
        QUESTION_CUE_RE.test(l) ||
        YES_NO_PROMPT_RE.test(l)
    )

const matchDialogPrompt = (
  recent: string[],
  i: number,
  depth: number,
  scan: DialogScan,
  minIndex: number
): boolean => {
  const line = recent[i] ?? ''
  const hasMenuContext =
    scan.sawStrongDialogCue ||
    (scan.sawDialogCue && scan.sawSiblingOption) ||
    (scan.sawSiblingOption && scan.shortNumberedOptions >= 2)
  const isAssistantProse = ASSISTANT_PROSE_LINE_RE.test(line) && !scan.sawStrongDialogCue

  if (hasMenuContext && TRUST_BLOCKER_RE.test(line)) considerPrompt(scan, 'trust', 6, i)
  if (hasMenuContext && MIGRATION_BLOCKER_RE.test(line)) considerPrompt(scan, 'migration', 5, i)
  if (QUESTION_STRONG_RE.test(line) && !isAssistantProse) {
    scan.sawPickerCue = true
    scan.sawStrongDialogCue = true
    considerPrompt(scan, 'question', 3.5, i)
  }
  if (
    scan.best?.kind !== 'permission' && // banner "API Usage Billing" must not beat permission
    (hasMenuContext || (depth <= 6 && scan.sawSiblingOption)) &&
    LOGIN_BLOCKER_RE.test(line) &&
    (hasMenuContext || !/^\s*\d+[.)]\s+\S.*[.!?]$/.test(line))
  ) {
    considerPrompt(scan, 'login', 4, i)
  }
  if (hasMenuContext && PERMISSION_BLOCKER_RE.test(line)) considerPrompt(scan, 'permission', 3, i)
  if (scan.sawDialogCue && QUESTION_CUE_RE.test(line) && !isAssistantProse) {
    scan.sawPickerCue = true
    considerPrompt(scan, 'question', 2.5, i)
  }
  if (scan.sawDialogCue && QUESTION_HEADER_RE.test(line)) considerPrompt(scan, 'question', 2.5, i)
  if (depth <= 5 && YES_NO_PROMPT_RE.test(line)) {
    const kind = /allow|proceed|run|execute|delete|overwrite|install|continue/i.test(line)
      ? 'permission'
      : 'question'
    const streamedToolOutput = /^\s+\S/.test(line) && !scan.sawDialogCue && !scan.sawSiblingOption
    considerPrompt(scan, kind, 3, i, streamedToolOutput)
  }
  if (isAssistantProse) return false
  // Picker/cancel footers are shared by local menus (/model, /help, autocomplete), so they only
  // supply dialog context; trust, permission, login, question, or decision options decide the kind.
  if (PICKER_BLOCKER_RE.test(line)) {
    scan.sawDialogCue = true
    scan.sawStrongDialogCue = true
    scan.sawPickerCue = true
  } else if (ESC_TO_CANCEL_RE.test(line)) {
    const dialogAbove = hasDialogContextAbove(recent, i, minIndex)
    if (
      !dialogAbove &&
      (STATUS_MODEL_BAR_RE.test(line) ||
        (!scan.sawStrongDialogCue && !scan.sawPickerCue && scan.menuCursorIndex < 0))
    ) {
      return true
    }
    scan.sawDialogCue = true
    scan.sawPickerCue = true
    if (dialogAbove) scan.sawStrongDialogCue = true
  }
  return false
}

const noteOptionLine = (line: string, i: number, scan: DialogScan): void => {
  if (NUMBERED_CURSOR_RE.test(line) && !TOOL_ACTIVITY_LINE_RE.test(line)) {
    scan.sawDialogCue = true
    scan.sawStrongDialogCue = true
    scan.sawPickerCue = true
    if (scan.menuCursorIndex < 0) scan.menuCursorIndex = i
  } else if ((scan.sawSiblingOption || scan.sawDialogCue) && PRIMARY_OPTION_CURSOR_RE.test(line)) {
    scan.sawDialogCue = true
    if (scan.sawSiblingOption) scan.sawStrongDialogCue = true
    if (scan.menuCursorIndex < 0) scan.menuCursorIndex = i
  } else if (
    scan.sawPickerCue &&
    (scan.sawSiblingOption || scan.sawDialogCue) &&
    BULLET_OPTION_CURSOR_RE.test(line) &&
    !TOOL_ACTIVITY_LINE_RE.test(line)
  ) {
    scan.sawDialogCue = true
  }
  if (DECISION_OPTION_ROW_RE.test(line) && !TIP_OR_TOOL_SUBLINE_RE.test(line)) {
    scan.decisionOptions += 1
  }
  if (OPTION_LIKE_LINE_RE.test(line) && !TIP_OR_TOOL_SUBLINE_RE.test(line)) {
    scan.sawSiblingOption = true
    if (/^\s*(?:[│┃]\s*)?\d+[.)]\s+\S/.test(line) && line.trim().length < 60) {
      scan.shortNumberedOptions += 1
    }
  }
}

const detectInteractivePromptLines = (
  nonEmpty: string[],
  busyScreen = isAgentBusyLines(nonEmpty)
): InteractivePromptMatch | null => {
  if (nonEmpty.length === 0) return null
  if (busyScreen) {
    const below = sliceBelowLastBusyLine(nonEmpty)
    return below.length > 0 ? detectInteractivePromptLines(below, false) : null
  }
  const recent = nonEmpty.slice(-28)
  const { composerTop, scanEnd } = findBottomRegion(recent)
  if (composerTop >= 0 || scanEnd < 0) return null
  if (hasComposerAutocomplete(recent, composerTop) || hasLocalSettingsMenu(recent, scanEnd)) {
    return null
  }
  const composer = findPersistentComposer(recent)
  const composerBelowMenu = composer && composer.bottom < scanEnd ? composer : null
  const minIndex = Math.max(0, scanEnd - 22)

  const scan: DialogScan = {
    sawDialogCue: false,
    sawStrongDialogCue: false,
    sawPickerCue: false,
    sawSiblingOption: false,
    sawActiveExecutionAbove: false,
    bestBareYesNo: false,
    shortNumberedOptions: 0,
    decisionOptions: 0,
    menuCursorIndex: -1,
    best: null,
  }

  for (let i = scanEnd; i >= minIndex; i -= 1) {
    if (composerBelowMenu && i === composerBelowMenu.bottom) {
      i = composerBelowMenu.top
      continue
    }
    const line = recent[i] ?? ''
    const depth = scanEnd - i
    if (isHardScanBoundary(line, scan)) break
    noteBoxBorder(line, depth, scan)
    if (isComposerBoundary(recent, i, depth, scan)) break
    if (matchDialogPrompt(recent, i, depth, scan, minIndex)) break
    noteOptionLine(line, i, scan)
  }

  if (
    scan.bestBareYesNo &&
    scan.sawActiveExecutionAbove &&
    !scan.sawDialogCue &&
    !scan.sawSiblingOption
  ) {
    scan.best = null
  }
  // Generic modal fallback requires decision-style choices; bare numbered/cursor lists stay silent.
  const hasDecisionMenu =
    scan.menuCursorIndex >= 0 && scan.sawStrongDialogCue && scan.decisionOptions >= 2
  if (!scan.best && hasDecisionMenu) considerPrompt(scan, 'modal', 1, scan.menuCursorIndex)
  const match = scan.best
  if (!match) return null

  const excerpt = recent
    .slice(Math.max(0, match.index - 6), Math.min(recent.length, match.index + 4))
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 480)

  return { kind: match.kind, label: INTERACTION_LABELS[match.kind], excerpt }
}

export const detectInteractivePrompt = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): InteractivePromptMatch | null =>
  detectInteractivePromptLines(
    normalizeScreenLines(screenOrRaw, {
      preRendered: options.preRendered,
      lines: 32,
      maxBytes: 8192,
    })
  )

export const analyzeInputScreen = (
  text: string,
  capabilities: PresetCapabilities | null | undefined,
  preRendered = true
) => {
  const rendered = preRendered ? text : summarizeTerminalTail(text, { lines: 30, maxBytes: 8192 })
  const lines = normalizeScreenLines(rendered, { preRendered: true })
  const waiting = separateClaudeWaiting(rendered, lines, capabilities)
  const nonEmpty = waiting?.foreground ?? lines
  const region = findBottomRegion(nonEmpty)
  const busyScreen = isAgentBusyLines(nonEmpty, region)
  const prompt = detectInteractivePromptLines(nonEmpty, busyScreen)
  const { composerTop, scanEnd } = region
  const menuEnd = composerTop >= 0 ? composerTop - 1 : scanEnd
  const localMenu = hasLocalSettingsMenu(nonEmpty, menuEnd)
  const autocomplete = hasComposerAutocomplete(nonEmpty, composerTop)
  const promptRegion = matchesPromptRegion(nonEmpty, capabilities, region)
  const recentStart = recentActivityStart(nonEmpty)
  const hasBusyHint = () =>
    nonEmpty
      .slice(recentStart)
      .some(
        (line, i) =>
          !TIP_OR_TOOL_SUBLINE_RE.test(line) &&
          isBusyFooterHint(line) &&
          !isDismissedCancelHint(line, recentStart + i, composerTop)
      )
  const ready =
    !busyScreen && !prompt && !localMenu && !autocomplete && promptRegion && !hasBusyHint()
  return {
    prompt,
    busy: busyScreen && !prompt,
    ready,
    claudeWaiting: waiting?.active === true && !busyScreen && !prompt && !localMenu,
    localMenu,
    autocomplete,
    promptRegion,
    hasContent: nonEmpty.length > 0,
  }
}

export const isPromptReady = (
  tailRaw: string,
  capabilities: PresetCapabilities | null | undefined,
  options: { preRendered?: boolean } = {}
): boolean => analyzeInputScreen(tailRaw, capabilities, options.preRendered === true).ready

export const analyzeRenderedScreen = (
  screen: string,
  capabilities: PresetCapabilities | null | undefined,
  options: { preRendered?: boolean } = {}
): { prompt: InteractivePromptMatch | null; busy: boolean; ready: boolean } => {
  const { prompt, busy, ready } = analyzeInputScreen(screen, capabilities, options.preRendered)
  return { prompt, busy, ready }
}
