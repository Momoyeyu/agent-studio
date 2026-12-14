import type { NodeInteractionKind, PresetCapabilities } from '../shared/types.ts'
import {
  ACTIVE_PROGRESS_LINE_RE,
  ACTIVE_SPINNER_RE,
  ASSISTANT_PROSE_LINE_RE,
  BARE_INPUT_PROMPT_RE,
  BOX_BORDER_RE,
  BOXED_COMPOSER_LINE_RE,
  BRAILLE_SPINNER_LINE_RE,
  BULLET_OPTION_CURSOR_RE,
  COMPOSER_LINE_RE,
  COMPOSER_PROMPT_LINE_RE,
  ESC_INTERRUPT_RE,
  ESC_TO_CANCEL_RE,
  findBottomRegion,
  HORIZONTAL_BOX_BORDER_RE,
  HORIZONTAL_RULE_RE,
  IDLE_HINT_RE,
  INTERRUPTED_BOUNDARY_RE,
  isAgentBusyLines,
  isBusyFooterHint,
  isDismissedCancelHint,
  isShellPromptLine,
  MIGRATION_BLOCKER_RE,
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

const LOGIN_BLOCKER_RE =
  /\b(?:Log in to|Sign in to|Sign in with|Login with|Log in with|Select (?:a )?login method|Choose (?:a )?login method|Select login|Enter your API key|Paste your API key|API usage billing|device code|Authenticate with|Authentication required|Login required)\b|(?:^|[│┃]\s*)(?:Log in|Sign in)\s*[?:.]?\s*$/i
const QUESTION_HEADER_RE = /^\s*(?:[│┃]\s*)?[?？]\s+\S.*[?？]\s*(?:[│┃]\s*)?$/
const GENERIC_CLI_PROMPT_RE = /(?:^|\n)\s*[❯›➜λ](?:[\s ]|$)/

const INTERACTION_LABELS: Record<NodeInteractionKind, string> = {
  trust: '信任目录确认',
  migration: '模型迁移提示',
  login: '登录认证提示',
  permission: '权限确认请求',
  question: '等待回答问题',
  modal: '交互确认弹窗',
}

export interface InteractivePromptMatch {
  kind: NodeInteractionKind
  label: string
  excerpt: string
}

const hasExplicitInteractiveCue = (line: string): boolean =>
  HORIZONTAL_BOX_BORDER_RE.test(line) ||
  PRIMARY_OPTION_CURSOR_RE.test(line) ||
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

const isHardScanBoundary = (line: string, scan: DialogScan): boolean => {
  if (ACTIVE_SPINNER_RE.test(line) || ESC_INTERRUPT_RE.test(line)) {
    scan.sawActiveExecutionAbove = true
    return true
  }
  return (
    STUDIO_MESSAGE_BOUNDARY_RE.test(line) ||
    IDLE_HINT_RE.test(line) ||
    INTERRUPTED_BOUNDARY_RE.test(line) ||
    BARE_INPUT_PROMPT_RE.test(line)
  )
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
    considerPrompt(scan, kind, 3, i, !scan.sawDialogCue && !scan.sawSiblingOption)
  }
  if (isAssistantProse) return false
  if (PICKER_BLOCKER_RE.test(line)) {
    scan.sawDialogCue = true
    scan.sawStrongDialogCue = true
    scan.sawPickerCue = true
    considerPrompt(scan, 'modal', 1, i)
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
    considerPrompt(scan, 'modal', 1, i)
  }
  return false
}

const noteOptionLine = (line: string, i: number, scan: DialogScan): void => {
  if (NUMBERED_CURSOR_RE.test(line)) {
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
  if (nonEmpty.length === 0 || busyScreen) return null
  const recent = nonEmpty.slice(-28)
  const lastIndex = recent.length - 1
  if (lastIndex < 0) return null
  const { composerTop } = findBottomRegion(recent)
  if (composerTop >= 0) return null
  const minIndex = Math.max(0, lastIndex - 22)

  const scan: DialogScan = {
    sawDialogCue: false,
    sawStrongDialogCue: false,
    sawPickerCue: false,
    sawSiblingOption: false,
    sawActiveExecutionAbove: false,
    bestBareYesNo: false,
    shortNumberedOptions: 0,
    menuCursorIndex: -1,
    best: null,
  }

  for (let i = lastIndex; i >= minIndex; i -= 1) {
    const line = recent[i] ?? ''
    const depth = lastIndex - i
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
  if (!scan.best && scan.menuCursorIndex >= 0)
    considerPrompt(scan, 'modal', 1, scan.menuCursorIndex)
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

export const detectInteractiveBlocker = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): string | null => detectInteractivePrompt(screenOrRaw, options)?.label ?? null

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

const matchesPromptRegion = (
  nonEmpty: string[],
  capabilities: PresetCapabilities | null | undefined
): boolean => {
  if (capabilities?.prompt_ready?.test(nonEmpty.slice(-15).join('\n'))) return true
  const { composerTop, composerBottom } = findBottomRegion(nonEmpty)
  if (composerTop >= 0) {
    if (BARE_INPUT_PROMPT_RE.test(nonEmpty[composerTop] ?? '')) return true
    if (isEmptyBoxedComposer(nonEmpty, composerTop, composerBottom)) return true
  }
  if (GENERIC_CLI_PROMPT_RE.test(nonEmpty.slice(-3).join('\n'))) return true
  return isShellPromptLine(nonEmpty[nonEmpty.length - 1] ?? '')
}

const isPromptReadyLines = (
  nonEmpty: string[],
  capabilities: PresetCapabilities | null | undefined
): boolean => {
  if (nonEmpty.length === 0 || !matchesPromptRegion(nonEmpty, capabilities)) return false
  const { composerTop } = findBottomRegion(nonEmpty)
  for (let i = Math.max(0, nonEmpty.length - 12); i < nonEmpty.length; i += 1) {
    const line = nonEmpty[i] ?? ''
    if (BRAILLE_SPINNER_LINE_RE.test(line) || ACTIVE_PROGRESS_LINE_RE.test(line)) return false
    if (isBusyFooterHint(line) && !isDismissedCancelHint(line, i, composerTop)) return false
  }
  return !detectInteractivePromptLines(nonEmpty)
}

export const isPromptReady = (
  tailRaw: string,
  capabilities: PresetCapabilities | null | undefined,
  options: { preRendered?: boolean } = {}
): boolean =>
  isPromptReadyLines(
    normalizeScreenLines(tailRaw, {
      preRendered: options.preRendered,
      lines: 30,
      maxBytes: 8192,
    }),
    capabilities
  )

export const analyzeRenderedScreen = (
  screen: string,
  capabilities: PresetCapabilities | null | undefined
): { prompt: InteractivePromptMatch | null; busy: boolean; ready: boolean } => {
  const nonEmpty = normalizeScreenLines(screen, { preRendered: true })
  const busyScreen = isAgentBusyLines(nonEmpty)
  const prompt = detectInteractivePromptLines(nonEmpty, busyScreen)
  const busy = busyScreen && !prompt
  const ready = !busy && !prompt && isPromptReadyLines(nonEmpty, capabilities)
  return { prompt, busy, ready }
}
