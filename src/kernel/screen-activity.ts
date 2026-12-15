import { summarizeTerminalTail } from './ansi.ts'

export const TRUST_BLOCKER_RE =
  /Do you trust|trust this (?:folder|directory|workspace|project)|trust the files in this|one you trust|Quick safety check|Trust and continue|Yes,\s*I trust/i
export const MIGRATION_BLOCKER_RE =
  /Model migration available|is retiring|migrate to (?:the )?(?:new|latest) model/i
export const PERMISSION_BLOCKER_RE =
  /Do you want to (?:proceed|allow|run|execute|make this edit|create|delete|write|modify|update|install)|Would you like to (?:run|execute|allow|proceed|apply|grant)|Allow (?:command|execution of|tool use|once|always)|Yes,\s*(?:and\s*)?(?:don'?t ask again|allow all)|Approval required|Permission required|Requesting permission|needs? your approval|requires? approval|Press enter to confirm or esc to cancel/i
export const QUESTION_STRONG_RE =
  /Enter to select\s*[·•]\s*↑\/↓ to navigate|\bSubmit answers\b|\bQuestion \d+ of \d+\b|\bSelect an option\b/i
export const QUESTION_CUE_RE =
  /\bEnter to select\b|\bType something\.?(?:\s*[│┃])?\s*$|\bAskUserQuestion\b/i
export const PICKER_BLOCKER_RE =
  /(?:↑↓|↑\/↓)\s*(?:to\s*)?navigate.*(?:Enter|enter)\s*(?:to\s*)?(?:select|confirm)|(?:Press\s+)?Enter to (?:confirm|select)/i
export const ESC_TO_CANCEL_RE = /(?:^|[\s(·•|│┃])(?:Press\s+)?Esc to cancel(?:$|[\s)·•|│┃,;])/i
export const STATUS_MODEL_BAR_RE = /\b(?:auto|default|fast|plan)\s*[·•|]\s*\S/i
export const LOGIN_BLOCKER_RE =
  /\b(?:Log in to|Sign in to|Sign in with|Login with|Log in with|Select (?:a )?login method|Choose (?:a )?login method|Select login|Enter your API key|Paste your API key|API usage billing|device code|Authenticate with|Authentication required|Login required)\b|(?:^|[│┃]\s*)(?:Log in|Sign in)\s*[?:.]?\s*$/i
export const YES_NO_PROMPT_RE =
  /(?:\((?:y\/n|Y\/n|y\/N|Y\/N)\)|\[(?:y\/n|Y\/n|y\/N|Y\/N)\])\s*:?\s*$/i

export const IDLE_HINT_RE =
  /\?\s+for shortcuts|shift\+tab to cycle|@\s*:\s*mention files|ctrl\+p\s+commands|Type your message|Ask anything|\d+%\s+context left/i
export const ESC_INTERRUPT_RE =
  /(?:^|[\s(·•|│┃])(?:(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?to\s+interrupt|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i
export const BARE_INPUT_PROMPT_RE =
  /^\s*(?:[│┃]\s*)?(?:[❯›]\s*|>\s*(?:Auto mode\b.*|Mode:.*|Type (?:your )?message.*|Ask anything.*)?|[│┃]\s*[>❯›]\s*(?:Type a message|Type your message|Ask anything)?\s*[│┃]\s*)$/
export const COMPOSER_LINE_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›]\s+\S/
export const COMPOSER_PROMPT_LINE_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›](?:\s|$)/
export const BOXED_COMPOSER_LINE_RE = /^\s*[│┃]\s*[>❯›]/
export const HORIZONTAL_RULE_RE = /^\s*[─━]{4,}\s*$/
export const PRIMARY_OPTION_CURSOR_RE = /^\s*(?:[│┃]\s*)?[❯›➤]\s+\S/
export const BULLET_OPTION_CURSOR_RE = /^\s*(?:[│┃]\s*)?[●◉▸▶]\s+\S/
export const NUMBERED_CURSOR_RE = /^\s*(?:[│┃]\s*)?[❯›➤]\s+\d+[.)]\s+\S/
const BOX_TOP_BORDER_RE = /^\s*[╭┌]([─━]{2,})[╮┐]\s*$/
const BOX_BOTTOM_BORDER_RE = /^\s*[╰└]([─━]{2,})[╯┘]\s*$/
export const HORIZONTAL_BOX_BORDER_RE = /^\s*(?:[╭╰┌└][─━]{2,}[╮╯┐┘])\s*$/
export const BOX_BORDER_RE = /^\s*(?:[╭╰┌└][─━]{2,}[╮╯┐┘]|[│┃].*[│┃])\s*$/
export const TIP_OR_TOOL_SUBLINE_RE = /^\s*(?:[│┃]\s*)?[└├⎿↳]\s/
export const INTERRUPTED_BOUNDARY_RE = /^\s*(?:[│┃]\s*)?(?:[⎿└↳]\s*)?Interrupted\b/i
export const ASSISTANT_PROSE_LINE_RE = /^\s*[⏺✻]\s+/
const MENU_OPTION_TEXT_RE =
  /^(?:Yes\b|No\b|Option\b|Other\b|Continue\b|Cancel\b|Allow\b|Accept\b|Decline\b|Skip\b|Trust\b|Type something|Sign in\b|Log in\b)/i
export const STUDIO_MESSAGE_BOUNDARY_RE = /<\/?studio-message\b/i
export const TOOL_ACTIVITY_LINE_RE =
  /^\s*(?:[│┃]\s*)?[●○◉◦▸▶]\s+(?:Ran|Called|Read|Reading|Edited|Edit|Wrote|Write|Writing|Checked|Explored|Searched|Search|Running|Thought|Thinking|Worked|Using|Bash|Glob|Grep|Task|WebFetch|WebSearch|Updated|Created|Deleted|Listed|Found)(?:\b|\()/i
export const OPTION_LIKE_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?:\d+[.)]\s+\S|(?:Yes\b|No\b|Option\b|Other\b|Continue\b|Cancel\b|Skip\b|Allow\b|Accept\b|Decline\b|Update\b|Trust\b|Switch\b|Exit\b|Quit\b|Type something|Sign in\b|Log in\b|Use\b))/i

const INTERRUPT_HINT_RE =
  /(?:^|[\s(·•|│┃,])(?:(?:press\s+)?(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?(?:to\s+)?(?:interrupt|cancel|stop|abort)|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i
const CANCEL_HINT_RE =
  /(?:^|[\s(·•|│┃])(?:Esc|Escape)\s+(?:to\s+)?(?:cancel|exit|close|dismiss|back)(?:$|[\s)·•|│┃,;])/i
export const BRAILLE_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[⠀-⣿](?:\s|$)/
export const ACTIVE_PROGRESS_LINE_RE =
  /^\s*(?:[│┃]\s*)?[·✢✳✶✻✽*●•◦○◐◓◑◒✦✧]\s+(?:[A-Z][A-Za-z0-9'-]*(?:\s+[A-Za-z0-9'./-]+){0,5})\s*(?:…|\.\.\.)(?:\s*\d+s)?(?:\s*\([^)]*\))?(?:\s*[│┃]\s*)?$/
export const BUSY_VERB_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?:[·✢✳✶✻✽*●•◦○◐◓◑◒▸▶✦✧]\s+)?(?:Generating|Running|Working|Thinking|Executing|Processing|Searching|Reading|Writing|Waiting|Compiling|Building|Testing|Installing|Fetching|Loading|Analyzing|Planning|Connecting|Retrying)\b[^\n]{0,64}(?:…|\.\.\.|\(\d+s|\s\d+s\b)/i
export const ACTIVE_SPINNER_RE = new RegExp(
  `(?:${BRAILLE_SPINNER_LINE_RE.source}|${ACTIVE_PROGRESS_LINE_RE.source}|${BUSY_VERB_LINE_RE.source})`
)

const POSIX_SHELL_PROMPT_RE = /(?:^|[\w~/\])\s])[$#]\s*$/
const ZSH_PERCENT_PROMPT_RE = /(?:^|[\s~/\])])%\s*$/
const PATH_SHELL_PROMPT_RE =
  /^(?:\[[^\]\n]{1,40}\]\s*|PS\s+)?(?:[➜➤]\s+)?(?:[\w.-]+@[\w.-]+(?::|\s)|~(?=[/\s])|\/[\w.-]+(?:\/[\w.-]+)*\/?|[A-Za-z]:\\)[^\n]{0,120}?(?:[❯›➜λ$#%✗>])\s*$/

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

export const isShellPromptLine = (line: string): boolean =>
  (POSIX_SHELL_PROMPT_RE.test(line) ||
    (ZSH_PERCENT_PROMPT_RE.test(line) && !/\d%\s*$/.test(line)) ||
    PATH_SHELL_PROMPT_RE.test(line)) &&
  !YES_NO_PROMPT_RE.test(line) &&
  !/[?？]\s*$/.test(line)

const isBusyActivityLine = (line: string): boolean =>
  BRAILLE_SPINNER_LINE_RE.test(line) ||
  ACTIVE_PROGRESS_LINE_RE.test(line) ||
  BUSY_VERB_LINE_RE.test(line)

export const isBusyFooterHint = (line: string): boolean =>
  INTERRUPT_HINT_RE.test(line) && !ASSISTANT_PROSE_LINE_RE.test(line)

// A dismiss/exit hint belongs to a dialog (active at the bottom, or closed above the composer),
// whereas "esc to interrupt" / "Ctrl+C to interrupt" means the CLI is actively running.
export const isDismissedCancelHint = (line: string, index: number, composerTop: number): boolean =>
  (composerTop < 0 ? CANCEL_HINT_RE.test(line) : index < composerTop) &&
  !ESC_INTERRUPT_RE.test(line) &&
  !/ctrl\s*\+\s*c/i.test(line)

const isDialogFooterLine = (line: string): boolean =>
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
    if (Math.abs((topBorder[1] ?? '').length - (bottomBorder[1] ?? '').length) > 6) return -1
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

const isInteractiveDialogWithCancelFooter = (nonEmpty: string[]): boolean => {
  for (const line of nonEmpty.slice(-12)) {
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

const LOCAL_SETTINGS_TITLE_RE =
  /^\s*(?:[│┃]\s*)?(?:(?:select|choose|switch|manage|configure|change|set)\b[^?？]{0,24}?\b(?:models?|themes?|output[- ]styles?|editing[- ]mode|editor[- ]mode|vim(?:\s+mode)?|permissions?|settings?|config(?:uration)?)\b[^?？]*|(?:settings?|config(?:uration)?|permissions|themes?|output[- ]style|vim(?:\s+mode)?|editing[- ]mode)\s*:?)\s*(?:[│┃]\s*)?$/i
const PERMISSION_REQUEST_RE =
  /Do you want to (?:proceed|allow|run|execute|make this edit|create|delete|write|modify|update|install)|Would you like to (?:run|execute|allow|proceed|apply|grant)|Allow (?:command|execution of|tool use|once|always)|Yes,\s*(?:and\s*)?(?:don'?t ask again|allow all)|Approval required|Permission required|Requesting permission|needs? your approval|requires? approval/i
const DECISION_MENU_CUE_RE = new RegExp(
  [
    TRUST_BLOCKER_RE.source,
    MIGRATION_BLOCKER_RE.source,
    PERMISSION_REQUEST_RE.source,
    LOGIN_BLOCKER_RE.source,
    YES_NO_PROMPT_RE.source,
    String.raw`\bSubmit answers\b|\bQuestion \d+ of \d+\b|\bSelect an option\b|\bAskUserQuestion\b|\bType something\.?`,
  ].join('|'),
  'i'
)
const NUMBERED_OPTION_ROW_RE = /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?\d+[.)]\s+\S/
const YES_NO_OPTION_RE = /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?(?:\d+[.)]\s+)?(?:Yes|No)\b/i

// Local settings pickers (/model, /theme, /config, /permissions) share menu chrome with decision
// prompts. Require a settings heading above a multi-option cursor menu and veto decision cues.
export const isLocalSettingsMenu = (lines: string[]): boolean => {
  if (lines.length < 3 || lines.some((l) => DECISION_MENU_CUE_RE.test(l))) return false
  const cursorIdx = lines.findIndex(
    (l) =>
      (PRIMARY_OPTION_CURSOR_RE.test(l) || BULLET_OPTION_CURSOR_RE.test(l)) &&
      !TOOL_ACTIVITY_LINE_RE.test(l)
  )
  if (cursorIdx < 1) return false
  const header = lines.slice(0, cursorIdx)
  if (header.some((l) => /[?？]\s*(?:[│┃]\s*)?$/.test(l))) return false
  if (!header.some((l) => LOCAL_SETTINGS_TITLE_RE.test(l))) return false
  const body = lines
    .slice(cursorIdx)
    .filter((l) => !isDialogFooterLine(l) && !HORIZONTAL_BOX_BORDER_RE.test(l))
  const numbered = body.filter((l) => NUMBERED_OPTION_ROW_RE.test(l)).length
  if (numbered < 2 && body.length < 2) return false
  return !body.some((l) => YES_NO_OPTION_RE.test(l))
}

// Child scripts leave Braille/progress lines in scrollback after exiting, whereas an agent's
// "esc to interrupt" cue is erased when the turn ends. Look for that cue above a CLI composer
// (expanded tool output can push it past the 12-line busy window), skipping ⎿ tool quotes and
// stopping at finished turns (assistant prose / Interrupted).
const hasLiveInterruptAboveComposer = (nonEmpty: string[], composerTop: number): boolean => {
  if (composerTop < 0 || isShellPromptLine(nonEmpty[composerTop] ?? '')) return false
  for (let i = composerTop - 1; i >= 0; i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (TIP_OR_TOOL_SUBLINE_RE.test(line)) continue
    if (ESC_INTERRUPT_RE.test(line)) return true
    if (INTERRUPTED_BOUNDARY_RE.test(line) || ASSISTANT_PROSE_LINE_RE.test(line)) break
  }
  return false
}

export const isAgentBusyLines = (nonEmpty: string[]): boolean => {
  const { composerTop } = findBottomRegion(nonEmpty)
  if (hasLiveInterruptAboveComposer(nonEmpty, composerTop)) return true
  let sawInterruptHint = false
  for (let i = Math.max(0, nonEmpty.length - 12); i < nonEmpty.length; i += 1) {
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
  capabilities: { prompt_ready?: RegExp } | null | undefined
): boolean => {
  if (capabilities?.prompt_ready?.test(nonEmpty.slice(-15).join('\n'))) return true
  const { composerTop, composerBottom } = findBottomRegion(nonEmpty)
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
