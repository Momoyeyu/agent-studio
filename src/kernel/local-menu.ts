import {
  ACTIVE_SPINNER_RE,
  ASSISTANT_PROSE_LINE_RE,
  BARE_INPUT_PROMPT_RE,
  BOX_BOTTOM_BORDER_RE,
  BOX_TOP_BORDER_RE,
  BULLET_OPTION_CURSOR_RE,
  ESC_INTERRUPT_RE,
  findPersistentComposer,
  HORIZONTAL_BOX_BORDER_RE,
  HORIZONTAL_RULE_RE,
  IDLE_HINT_RE,
  INTERRUPTED_BOUNDARY_RE,
  isDialogFooterLine,
  MIGRATION_BLOCKER_RE,
  NUMBERED_CURSOR_RE,
  PRIMARY_OPTION_CURSOR_RE,
  STUDIO_MESSAGE_BOUNDARY_RE,
  TOOL_ACTIVITY_LINE_RE,
  TRUST_BLOCKER_RE,
  YES_NO_PROMPT_RE,
} from './screen-activity.ts'

const LOCAL_SETTINGS_TITLE_RE =
  /^\s*(?:[│┃]\s*)?(?:(?:select|choose|switch|manage|configure|change|set|search)\b[^?？]{0,32}?\b(?:models?|themes?|text[- ]styles?|output[- ]styles?|editing[- ]modes?|editor[- ]modes?|vim(?:\s+mode)?|permissions?|settings?|config(?:uration)?|reasoning(?:\s+effort)?|effort|commands?|shortcuts?|keybindings?|mcp(?:\s+servers?)?|features?)\b[^?？]*|(?:help|commands?|keyboard[- ]shortcuts?|shortcuts?|settings?|config(?:uration)?|permissions?(?:\s+settings?)?|allow rules|ask rules|deny rules|themes?|output[- ]style|vim(?:\s+mode)?|editing[- ]mode|models?|reasoning effort|experimental(?:\s+features?)?|features?)\s*:?)\s*(?:[│┃]\s*)?$/i
// Tabbed full-screen panels (Claude /config, /permissions, /status, /help) put a Title-Case tab
// bar directly under an upper-block rule instead of a "Select …" heading.
export const PANEL_TOP_RULE_RE = /^\s*[▔─━]{4,}\s*$/
export const PANEL_TAB_BAR_RE =
  /^\s*(?:[│┃]\s*)?(?:Settings|Permissions|Config|Status|Usage|Stats|Help|Theme|Model|Agents|Hooks|Memory|Shortcuts|Keybindings)(?:\s{2,}[A-Z][\w -]*)+\s*(?:[│┃]\s*)?$/
// Menu descriptions ("everything else needs your approval first") are not prompts, so the veto
// uses only unambiguous request phrasings; `PERMISSION_BLOCKER_RE` keeps the broader approval cue.
const PERMISSION_REQUEST_RE =
  /Do you want to (?:proceed|allow|run|execute|make this edit|create|delete|write|modify|update|install)|Would you like to (?:run|execute|allow|proceed|apply|grant)|(?:Run|Allow|Approve|Execute) this (?:command|tool|action)\b|Allow (?:command|execution of|tool use|once|always)|Yes,\s*(?:and\s*)?(?:don'?t ask again|allow all)|Approval required|Permission required|Requesting permission/i
const LOGIN_MENU_CUE_RE =
  /\b(?:Log in to|Sign in to|Sign in with|Login with|Log in with|Select (?:a )?login method|Choose (?:a )?login method|Select login|Enter your API key|Paste your API key|device code|Authenticate with|Authentication required|Login required)\b/i
const DECISION_MENU_CUE_RE = new RegExp(
  [
    TRUST_BLOCKER_RE.source,
    MIGRATION_BLOCKER_RE.source,
    PERMISSION_REQUEST_RE.source,
    LOGIN_MENU_CUE_RE.source,
    YES_NO_PROMPT_RE.source,
    String.raw`\bSubmit answers\b|\bQuestion \d+ of \d+\b|\bSelect an option\b|\bAskUserQuestion\b|\bType something\.?`,
  ].join('|'),
  'i'
)
const NUMBERED_OPTION_ROW_RE = /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?\d+[.)]\s+\S/
const SLASH_COMMAND_ROW_RE = /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?\/[a-z][\w:-]*(?:\s|$)/i
const YES_NO_OPTION_RE = /^\s*(?:[│┃]\s*)?(?:[❯›➤●◉▸▶]\s+)?(?:\d+[.)]\s+)?(?:Yes|No)\b/i
const COMMAND_ECHO_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?>\s*\/\S/
const COMPOSER_AUTOCOMPLETE_DRAFT_RE =
  /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›]\s+(?:\/[^\s│┃]*|(?:.*\s)?@[^\s│┃]*)\s*(?:[│┃]\s*)?$/

const isMenuBoundary = (line: string): boolean =>
  BOX_TOP_BORDER_RE.test(line) ||
  PANEL_TOP_RULE_RE.test(line) ||
  ASSISTANT_PROSE_LINE_RE.test(line) ||
  INTERRUPTED_BOUNDARY_RE.test(line) ||
  BARE_INPUT_PROMPT_RE.test(line) ||
  STUDIO_MESSAGE_BOUNDARY_RE.test(line) ||
  COMMAND_ECHO_RE.test(line)

const isMenuCursorRow = (line: string): boolean =>
  (NUMBERED_CURSOR_RE.test(line) ||
    PRIMARY_OPTION_CURSOR_RE.test(line) ||
    BULLET_OPTION_CURSOR_RE.test(line)) &&
  !TOOL_ACTIVITY_LINE_RE.test(line)

// Local pickers (/model, /help, /theme, /config, /permissions, command lists) share menu chrome
// with decision prompts. Inspect only the menu's own header and options (bounded by its box or
// turn boundary, never unrelated scrollback) and veto real permission/trust/login/question cues.
export const isLocalSettingsMenu = (lines: string[]): boolean => {
  if (lines.length < 3) return false
  let cursorIdx = -1
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    if (isMenuCursorRow(lines[i] ?? '')) {
      cursorIdx = i
      break
    }
  }
  if (cursorIdx < 1) return false
  const header: string[] = []
  for (
    let i = cursorIdx - 1;
    i >= Math.max(0, cursorIdx - 24) && !isMenuBoundary(lines[i] ?? '');
    i -= 1
  ) {
    header.unshift(lines[i] ?? '')
  }
  const body: string[] = []
  for (let i = cursorIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (i > cursorIdx && isMenuBoundary(line)) break
    if (!isDialogFooterLine(line) && !HORIZONTAL_BOX_BORDER_RE.test(line)) body.push(line)
  }
  if (header.some((l) => /[?？]\s*(?:[│┃]\s*)?$/.test(l))) return false
  if ([...header, ...body].some((l) => DECISION_MENU_CUE_RE.test(l))) return false
  if (body.some((l) => YES_NO_OPTION_RE.test(l))) return false
  const numbered = body.filter((l) => NUMBERED_OPTION_ROW_RE.test(l)).length
  const slash = body.filter((l) => SLASH_COMMAND_ROW_RE.test(l)).length
  const hasSettingsTitle = header.some(
    (l) => LOCAL_SETTINGS_TITLE_RE.test(l) || PANEL_TAB_BAR_RE.test(l)
  )
  if (numbered < 2 && slash < 2 && body.length < (hasSettingsTitle ? 1 : 2)) return false
  return slash >= 2 || hasSettingsTitle
}

export const hasLocalSettingsMenu = (nonEmpty: string[], endIndex: number): boolean => {
  const composer = findPersistentComposer(nonEmpty)
  const end = composer && composer.bottom <= endIndex ? composer.top - 1 : endIndex
  if (end < 1) return false
  let start = Math.max(0, end - 40)
  let sawBoxBottom = BOX_BOTTOM_BORDER_RE.test(nonEmpty[end] ?? '')
  // Rule-framed menus (Kimi) draw a plain ─── bottom rule above the status bar; step over that one
  // rule so the scan reaches the menu's own top rule instead of truncating to the status bar.
  let sawRuleBottom = false
  for (let i = end; i > start; i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (sawBoxBottom && BOX_TOP_BORDER_RE.test(line)) {
      start = i
      break
    }
    if (BOX_BOTTOM_BORDER_RE.test(line)) sawBoxBottom = true
    if (!sawRuleBottom && HORIZONTAL_RULE_RE.test(line)) {
      sawRuleBottom = true
      continue
    }
    if (
      ACTIVE_SPINNER_RE.test(line) ||
      ESC_INTERRUPT_RE.test(line) ||
      IDLE_HINT_RE.test(line) ||
      isMenuBoundary(line)
    ) {
      start = i
      break
    }
  }
  return isLocalSettingsMenu(nonEmpty.slice(start, end + 1))
}

export const hasComposerAutocomplete = (nonEmpty: string[], composerTop: number): boolean => {
  const promptIdx = findPersistentComposer(nonEmpty)?.prompt ?? -1
  if (promptIdx >= 0) {
    return COMPOSER_AUTOCOMPLETE_DRAFT_RE.test(nonEmpty[promptIdx] ?? '')
  }
  if (composerTop < 0) return false
  const draftLine = BOX_TOP_BORDER_RE.test(nonEmpty[composerTop] ?? '')
    ? (nonEmpty[composerTop + 1] ?? '')
    : (nonEmpty[composerTop] ?? '')
  return COMPOSER_AUTOCOMPLETE_DRAFT_RE.test(draftLine)
}
