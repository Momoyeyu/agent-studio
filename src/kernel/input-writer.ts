import { isTerminalProtocolReply } from '../shared/terminal.ts'
import type { NodeInteractionKind, PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars|\d+ lines pasted)/i

const TRUST_BLOCKER_RE =
  /Do you trust|trust this (?:folder|directory|workspace|project)|trust the files in this|one you trust|Quick safety check|Trust and continue|Yes,\s*I trust/i
const MIGRATION_BLOCKER_RE =
  /Model migration available|is retiring|migrate to (?:the )?(?:new|latest) model/i
const LOGIN_BLOCKER_RE =
  /\b(?:Log in to|Sign in to|Sign in with|Login with|Log in with|Select (?:a )?login method|Choose (?:a )?login method|Select login|Enter your API key|Paste your API key|API usage billing|device code|Authenticate with|Authentication required|Login required)\b|(?:^|[│┃]\s*)(?:Log in|Sign in)\s*[?:.]?\s*$/i
const PERMISSION_BLOCKER_RE =
  /Do you want to (?:proceed|allow|run|execute|make this edit|create|delete|write|modify|update|install)|Would you like to (?:run|execute|allow|proceed|apply|grant)|Allow (?:command|execution of|tool use|once|always)|Yes,\s*(?:and\s*)?(?:don'?t ask again|allow all)|Approval required|Permission required|Requesting permission|needs? your approval|requires? approval|Press enter to confirm or esc to cancel/i
const QUESTION_STRONG_RE =
  /Enter to select\s*[·•]\s*↑\/↓ to navigate|\bSubmit answers\b|\bQuestion \d+ of \d+\b|\bSelect an option\b/i
const QUESTION_CUE_RE =
  /\bEnter to select\b|\bType something\.?(?:\s*[│┃])?\s*$|\bAskUserQuestion\b/i
const PICKER_BLOCKER_RE =
  /(?:↑↓|↑\/↓)\s*(?:to\s*)?navigate.*(?:Enter|enter)\s*(?:to\s*)?(?:select|confirm)|(?:Press\s+)?Enter to (?:confirm|select)/i
const ESC_TO_CANCEL_RE = /(?:^|[\s(·•|│┃])(?:Press\s+)?Esc to cancel(?:$|[\s)·•|│┃,;])/i
const STATUS_MODEL_BAR_RE = /\b(?:auto|default|fast|plan)\s*[·•|]\s*\S/i
const YES_NO_PROMPT_RE = /(?:\((?:y\/n|Y\/n|y\/N|Y\/N)\)|\[(?:y\/n|Y\/n|y\/N|Y\/N)\])\s*:?\s*$/i
const QUESTION_HEADER_RE = /^\s*(?:[│┃]\s*)?[?？]\s+\S.*[?？]\s*(?:[│┃]\s*)?$/

const IDLE_HINT_RE =
  /\?\s+for shortcuts|shift\+tab to cycle|@\s*:\s*mention files|ctrl\+p\s+commands|Type your message|Ask anything|\d+%\s+context left/i
const ESC_INTERRUPT_RE =
  /(?:^|[\s(·•|│┃])(?:(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?to\s+interrupt|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i
const BARE_INPUT_PROMPT_RE =
  /^\s*(?:[│┃]\s*)?(?:[❯›]\s*|>\s*(?:Auto mode\b.*|Mode:.*|Type (?:your )?message.*|Ask anything.*)?|[│┃]\s*[>❯›]\s*(?:Type a message|Type your message|Ask anything)?\s*[│┃]\s*)$/
const COMPOSER_LINE_RE = /^\s*(?:[│┃]\s*>|[❯›])\s+\S/
const BOXED_GT_COMPOSER_RE = /^\s*[│┃]\s*>/
const HORIZONTAL_RULE_RE = /^\s*[─━]{4,}\s*$/
const PRIMARY_OPTION_CURSOR_RE = /^\s*(?:[│┃]\s*)?[❯›➤]\s+\S/
const BULLET_OPTION_CURSOR_RE = /^\s*(?:[│┃]\s*)?[●◉▸▶]\s+\S/
const NUMBERED_CURSOR_RE = /^\s*(?:[│┃]\s*)?[❯›➤]\s+\d+[.)]\s+\S/
const HORIZONTAL_BOX_BORDER_RE = /^\s*(?:[╭╰┌└][─━]{2,}[╮╯┐┘])\s*$/
const BOX_BORDER_RE = /^\s*(?:[╭╰┌└][─━]{2,}[╮╯┐┘]|[│┃].*[│┃])\s*$/
const TIP_OR_TOOL_SUBLINE_RE = /^\s*(?:[│┃]\s*)?[└├⎿↳]\s/
const STUDIO_MESSAGE_BOUNDARY_RE = /<\/?studio-message\b/i
const TOOL_ACTIVITY_LINE_RE =
  /^\s*(?:[│┃]\s*)?[●○◉◦▸▶]\s+(?:Ran|Called|Read|Reading|Edited|Edit|Wrote|Write|Writing|Checked|Explored|Searched|Search|Running|Thought|Thinking|Worked|Using|Bash|Glob|Grep|Task|WebFetch|WebSearch|Updated|Created|Deleted|Listed|Found)(?:\b|\()/i

// Unquoted TUI footer/status hints that real agent CLIs only display while actively executing.
const INTERRUPT_HINT_RE =
  /(?:^|[\s(·•|│┃,])(?:(?:press\s+)?(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?(?:to\s+)?(?:interrupt|cancel|stop|abort)|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i

// Leading Braille spinner frame (covers both U+280x and U+28xx/U+28Fx spinner sets).
const BRAILLE_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[⠀-⣿](?:\s|$)/

// Short active spinner/progress line ending in ellipsis (distinguishes "✶ Thinking… (12s)" from
// completed summary lines like "✻ Worked for 1m 6s" and regular prose bullets).
const ACTIVE_PROGRESS_LINE_RE =
  /^\s*(?:[│┃]\s*)?[·✢✳✶✻✽*●•◦○◐◓◑◒✦✧]\s+(?:[A-Z][A-Za-z0-9'-]*(?:\s+[A-Za-z0-9'./-]+){0,5})\s*(?:…|\.\.\.)(?:\s*\d+s)?(?:\s*\([^)]*\))?(?:\s*[│┃]\s*)?$/

const BUSY_VERB_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?:[·✢✳✶✻✽*●•◦○◐◓◑◒▸▶✦✧]\s+)?(?:Generating|Running|Working|Thinking|Executing|Processing|Searching|Reading|Writing|Waiting|Compiling|Building|Testing|Installing|Fetching|Loading|Analyzing|Planning|Connecting|Retrying)\b[^\n]{0,64}(?:…|\.\.\.|\(\d+s|\s\d+s\b)/i

// Standard interactive CLI / POSIX shell prompts for custom presets without explicit prompt_ready.
const GENERIC_CLI_PROMPT_RE = /(?:^|\n)\s*[❯›➜λ](?:[\s\u00a0]|$)/
const POSIX_SHELL_PROMPT_RE = /(?:^|[\w~/\])\s])[$#]\s*$/
const ZSH_PERCENT_PROMPT_RE = /(?:^|[\s~/\])])%\s*$/

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface WriterTarget {
  isAlive: () => boolean
  write: (data: string) => void
  getOutputLength: () => number
  getOutputSince: (offset: number) => string
  getTail: () => string
  getScreen?: () => string
  isBracketedPasteEnabled?: () => boolean
  onPromptSubmitted?: (text: string) => void
}

export interface WaitForPromptOptions {
  timeoutMs?: number
  strictReady?: boolean
  settleMs?: number
  onBlockerChange?: (reason: string | null) => void
}

const normalizeScreenLines = (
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

const isBusyActivityLine = (line: string): boolean =>
  BRAILLE_SPINNER_LINE_RE.test(line) ||
  ACTIVE_PROGRESS_LINE_RE.test(line) ||
  BUSY_VERB_LINE_RE.test(line)

const ACTIVE_SPINNER_RE = new RegExp(
  `(?:${BRAILLE_SPINNER_LINE_RE.source}|${ACTIVE_PROGRESS_LINE_RE.source}|${BUSY_VERB_LINE_RE.source})`
)

const hasExplicitInteractiveCue = (line: string): boolean =>
  HORIZONTAL_BOX_BORDER_RE.test(line) ||
  PRIMARY_OPTION_CURSOR_RE.test(line) ||
  PICKER_BLOCKER_RE.test(line) ||
  QUESTION_STRONG_RE.test(line)

const CANCEL_HINT_RE =
  /(?:^|[\s(·•|│┃])(?:Esc|Escape)\s+(?:to\s+)?(?:cancel|exit|close|dismiss|back)(?:$|[\s)·•|│┃,;])/i

// Interactive dialogs (e.g. Claude Code / Kimi trust, migration, and permission prompts) can print
// "Esc to cancel" or "Esc cancel" in their footer. Distinguish those from busy footers
// ("esc to cancel · auto · Gemini" / spinner + "esc to cancel").
const isInteractiveDialogWithCancelFooter = (nonEmpty: string[]): boolean => {
  const bottom = nonEmpty.slice(-12)
  for (const line of bottom) {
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
  let sawCancelOrPicker = false
  for (let i = lastIdx; i >= Math.max(0, lastIdx - 4); i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (CANCEL_HINT_RE.test(line) || PICKER_BLOCKER_RE.test(line)) {
      sawCancelOrPicker = true
      break
    }
  }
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

const OPTION_LIKE_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?:\d+[.)]\s+\S|(?:Yes\b|No\b|Option\b|Other\b|Continue\b|Cancel\b|Skip\b|Allow\b|Accept\b|Decline\b|Update\b|Trust\b|Switch\b|Exit\b|Quit\b|Type something|Sign in\b|Log in\b|Use\b))/i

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

const detectInteractivePromptLines = (
  nonEmpty: string[],
  busyScreen = isAgentBusyLines(nonEmpty)
): InteractivePromptMatch | null => {
  if (nonEmpty.length === 0) return null
  if (busyScreen && !isInteractiveDialogWithCancelFooter(nonEmpty)) {
    return null
  }
  const recent = nonEmpty.slice(-28)
  const lastIndex = recent.length - 1
  if (lastIndex < 0) return null
  const lastLine = recent[lastIndex] ?? ''
  if (
    (POSIX_SHELL_PROMPT_RE.test(lastLine) || ZSH_PERCENT_PROMPT_RE.test(lastLine)) &&
    !YES_NO_PROMPT_RE.test(lastLine)
  ) {
    return null
  }

  let sawDialogCue = false
  let sawStrongDialogCue = false
  let sawPickerCue = false
  let sawSiblingOption = false
  let shortNumberedOptions = 0
  let menuCursorIndex = -1
  let best: { kind: NodeInteractionKind; priority: number; index: number } | null = null

  const consider = (kind: NodeInteractionKind, priority: number, index: number) => {
    if (!best || priority > best.priority) {
      best = { kind, priority, index }
    }
  }

  for (let i = lastIndex; i >= Math.max(0, lastIndex - 22); i -= 1) {
    const line = recent[i] ?? ''
    const depth = lastIndex - i

    if (STUDIO_MESSAGE_BOUNDARY_RE.test(line)) break
    if (IDLE_HINT_RE.test(line) || ESC_INTERRUPT_RE.test(line) || ACTIVE_SPINNER_RE.test(line)) {
      break
    }
    if (BARE_INPUT_PROMPT_RE.test(line)) {
      break
    }
    if (HORIZONTAL_BOX_BORDER_RE.test(line)) {
      if (depth <= 14) {
        sawDialogCue = true
        sawStrongDialogCue = true
      }
    } else if (
      sawStrongDialogCue &&
      BOX_BORDER_RE.test(line) &&
      !TIP_OR_TOOL_SUBLINE_RE.test(line)
    ) {
      if (depth <= 14) sawDialogCue = true
    }
    if (/^\s*>\s+\S/.test(line)) {
      const below = recent[i + 1] ?? ''
      const above = recent[i - 1] ?? ''
      if (HORIZONTAL_RULE_RE.test(below) || HORIZONTAL_RULE_RE.test(above) || depth <= 2) {
        break
      }
    }
    if (COMPOSER_LINE_RE.test(line) && !NUMBERED_CURSOR_RE.test(line)) {
      const below = recent[i + 1] ?? ''
      const above = recent[i - 1] ?? ''
      const optionText = line.replace(/^\s*(?:[│┃]\s*)?[❯›➤>]\s+/, '')
      const isInputBox =
        HORIZONTAL_RULE_RE.test(below) ||
        HORIZONTAL_RULE_RE.test(above) ||
        (!sawPickerCue &&
          !sawSiblingOption &&
          (BOXED_GT_COMPOSER_RE.test(line) ||
            BOX_BORDER_RE.test(below) ||
            BOX_BORDER_RE.test(above))) ||
        (!sawDialogCue && !sawSiblingOption && !OPTION_LIKE_LINE_RE.test(optionText))
      if (isInputBox) break
    }

    const hasMenuContext =
      sawStrongDialogCue ||
      (sawDialogCue && sawSiblingOption) ||
      (sawSiblingOption && shortNumberedOptions >= 2)

    if (hasMenuContext && TRUST_BLOCKER_RE.test(line)) {
      consider('trust', 6, i)
    }
    if (hasMenuContext && MIGRATION_BLOCKER_RE.test(line)) {
      consider('migration', 5, i)
    }
    if (QUESTION_STRONG_RE.test(line)) {
      sawPickerCue = true
      sawStrongDialogCue = true
      consider('question', 3.5, i)
    }
    if (
      (hasMenuContext || (depth <= 6 && sawSiblingOption)) &&
      LOGIN_BLOCKER_RE.test(line) &&
      (hasMenuContext || !/^\s*\d+[.)]\s+\S.*[.!?]$/.test(line))
    ) {
      consider('login', 4, i)
    }
    if (hasMenuContext && PERMISSION_BLOCKER_RE.test(line)) {
      consider('permission', 3, i)
    }
    if (sawDialogCue && QUESTION_CUE_RE.test(line)) {
      sawPickerCue = true
      consider('question', 2.5, i)
    }
    if (sawDialogCue && QUESTION_HEADER_RE.test(line)) {
      consider('question', 2.5, i)
    }
    if (depth <= 5 && YES_NO_PROMPT_RE.test(line)) {
      const kind = /allow|proceed|run|execute|delete|overwrite|install|continue/i.test(line)
        ? 'permission'
        : 'question'
      consider(kind, 3, i)
    }
    if (PICKER_BLOCKER_RE.test(line)) {
      sawDialogCue = true
      sawStrongDialogCue = true
      sawPickerCue = true
      consider('modal', 1, i)
    } else if (ESC_TO_CANCEL_RE.test(line)) {
      const above = recent.slice(Math.max(0, i - 14), i)
      const dialogAbove = above.some(
        (l) =>
          hasExplicitInteractiveCue(l) ||
          TRUST_BLOCKER_RE.test(l) ||
          PERMISSION_BLOCKER_RE.test(l) ||
          QUESTION_CUE_RE.test(l) ||
          YES_NO_PROMPT_RE.test(l)
      )
      if (
        !dialogAbove &&
        (STATUS_MODEL_BAR_RE.test(line) ||
          (!sawStrongDialogCue && !sawPickerCue && menuCursorIndex < 0))
      ) {
        break
      }
      sawDialogCue = true
      sawPickerCue = true
      if (dialogAbove) sawStrongDialogCue = true
      consider('modal', 1, i)
    }
    if (NUMBERED_CURSOR_RE.test(line)) {
      sawDialogCue = true
      sawStrongDialogCue = true
      sawPickerCue = true
      if (menuCursorIndex < 0) menuCursorIndex = i
    } else if ((sawSiblingOption || sawDialogCue) && PRIMARY_OPTION_CURSOR_RE.test(line)) {
      sawDialogCue = true
      if (sawSiblingOption) sawStrongDialogCue = true
      if (menuCursorIndex < 0) menuCursorIndex = i
    } else if (
      sawPickerCue &&
      (sawSiblingOption || sawDialogCue) &&
      BULLET_OPTION_CURSOR_RE.test(line) &&
      !TOOL_ACTIVITY_LINE_RE.test(line)
    ) {
      sawDialogCue = true
    }
    if (OPTION_LIKE_LINE_RE.test(line) && !TIP_OR_TOOL_SUBLINE_RE.test(line)) {
      sawSiblingOption = true
      if (/^\s*(?:[│┃]\s*)?\d+[.)]\s+\S/.test(line) && line.trim().length < 60) {
        shortNumberedOptions += 1
      }
    }
  }

  if (!best && menuCursorIndex >= 0) {
    consider('modal', 1, menuCursorIndex)
  }
  const match = best as { kind: NodeInteractionKind; priority: number; index: number } | null
  if (!match) return null

  const start = Math.max(0, match.index - 6)
  const end = Math.min(recent.length, match.index + 4)
  const excerpt = recent
    .slice(start, end)
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 480)

  return {
    kind: match.kind,
    label: INTERACTION_LABELS[match.kind],
    excerpt,
  }
}

export const detectInteractiveBlocker = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): string | null => detectInteractivePrompt(screenOrRaw, options)?.label ?? null

const ESC = '\u001b'
const DEL = '\u007f'

const NAMED_KEYS: Record<string, string> = {
  enter: '\r',
  return: '\r',
  esc: ESC,
  escape: ESC,
  tab: '\t',
  'shift+tab': `${ESC}[Z`,
  backtab: `${ESC}[Z`,
  btab: `${ESC}[Z`,
  space: ' ',
  spacebar: ' ',
  backspace: DEL,
  bs: DEL,
  insert: `${ESC}[2~`,
  ins: `${ESC}[2~`,
  delete: `${ESC}[3~`,
  del: `${ESC}[3~`,
  pageup: `${ESC}[5~`,
  pgup: `${ESC}[5~`,
  pagedown: `${ESC}[6~`,
  pgdn: `${ESC}[6~`,
  f1: `${ESC}OP`,
  f2: `${ESC}OQ`,
  f3: `${ESC}OR`,
  f4: `${ESC}OS`,
  f5: `${ESC}[15~`,
  f6: `${ESC}[17~`,
  f7: `${ESC}[18~`,
  f8: `${ESC}[19~`,
  f9: `${ESC}[20~`,
  f10: `${ESC}[21~`,
  f11: `${ESC}[23~`,
  f12: `${ESC}[24~`,
}

const CURSOR_KEYS: Record<string, string> = {
  up: 'A',
  arrowup: 'A',
  down: 'B',
  arrowdown: 'B',
  right: 'C',
  arrowright: 'C',
  left: 'D',
  arrowleft: 'D',
  home: 'H',
  end: 'F',
}

const KITTY_MOD_BITS: Record<string, number> = {
  shift: 1,
  alt: 2,
  opt: 2,
  option: 2,
  meta: 2,
  ctrl: 4,
  control: 4,
  cmd: 8,
  super: 8,
  win: 8,
}

const TILDE_KEYS: Record<string, number> = {
  insert: 2,
  ins: 2,
  delete: 3,
  del: 3,
  pageup: 5,
  pgup: 5,
  pagedown: 6,
  pgdn: 6,
  f5: 15,
  f6: 17,
  f7: 18,
  f8: 19,
  f9: 20,
  f10: 21,
  f11: 23,
  f12: 24,
}

const SS3_FUNCTION_KEYS: Record<string, string> = {
  f1: 'P',
  f2: 'Q',
  f3: 'R',
  f4: 'S',
}

const KITTY_KEY_CODES: Record<string, number> = {
  enter: 13,
  return: 13,
  esc: 27,
  escape: 27,
  tab: 9,
  space: 32,
  spacebar: 32,
  backspace: 127,
  bs: 127,
}

// US-ASCII base keys for shifted punctuation so Kitty flag 4 (alternate keys) can report
// `base:shifted` pairs such as `\x1b[45:95;6u` (Ctrl+Shift+-) and `\x1b[61:43;6u` (Ctrl+Shift+=).
const SHIFTED_ASCII_TO_BASE: Record<string, string> = {
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/',
}

const BASE_ASCII_TO_SHIFTED: Record<string, string> = Object.fromEntries(
  Object.entries(SHIFTED_ASCII_TO_BASE).map(([shifted, base]) => [base, shifted])
)

const splitKeyModifiers = (normalized: string): { mods: string[]; base: string } => {
  // Preserve a literal `+` base key (`ctrl++` / `ctrl+shift++`).
  if (normalized.endsWith('++')) {
    const head = normalized.slice(0, -2)
    return { mods: head ? head.split('+') : [], base: '+' }
  }
  const idx = normalized.lastIndexOf('+')
  if (idx <= 0) return { mods: [], base: normalized }
  return { mods: normalized.slice(0, idx).split('+'), base: normalized.slice(idx + 1) }
}

const kittyBaseCode = (base: string, shifted: boolean, reportAlternate: boolean): string | null => {
  if (base.length !== 1) return null
  const code = base.charCodeAt(0)
  if (code < 0x20 || code > 0x7e) return null
  const unshifted = /^[a-zA-Z]$/.test(base)
    ? base.toLowerCase()
    : (SHIFTED_ASCII_TO_BASE[base] ?? base)
  const baseCode = unshifted.charCodeAt(0)
  if (!shifted || !reportAlternate) return `${baseCode}`
  const shiftedCode = /^[a-z]$/.test(unshifted)
    ? unshifted.toUpperCase().charCodeAt(0)
    : (BASE_ASCII_TO_SHIFTED[unshifted] ?? unshifted).charCodeAt(0)
  return baseCode === shiftedCode ? `${baseCode}` : `${baseCode}:${shiftedCode}`
}

const encodeKittyKey = (normalized: string, kittyFlags: number): string | null => {
  const reportAll = (kittyFlags & 8) !== 0
  if (normalized === 'enter' || normalized === 'return') return reportAll ? `${ESC}[13u` : '\r'
  if (normalized === 'esc' || normalized === 'escape') return `${ESC}[27u`
  if (normalized === 'tab') return reportAll ? `${ESC}[9u` : '\t'
  if (normalized === 'shift+tab' || normalized === 'backtab' || normalized === 'btab') {
    return `${ESC}[9;2u`
  }
  if (normalized === 'backspace' || normalized === 'bs') {
    return reportAll ? `${ESC}[127u` : DEL
  }

  const { mods: modNames, base } = splitKeyModifiers(normalized)
  if (modNames.length === 0) return null
  let mask = 0
  for (const mod of modNames) {
    const bit = Object.hasOwn(KITTY_MOD_BITS, mod) ? KITTY_MOD_BITS[mod] : undefined
    if (!bit) return null
    mask |= bit
  }
  if (mask === 0) return null
  const mods = mask + 1

  const cursorFinal = CURSOR_KEYS[base]
  if (cursorFinal) return `${ESC}[1;${mods}${cursorFinal}`
  const ss3Final = Object.hasOwn(SS3_FUNCTION_KEYS, base) ? SS3_FUNCTION_KEYS[base] : undefined
  if (ss3Final) return `${ESC}[1;${mods}${ss3Final}`
  const tildeNumber = Object.hasOwn(TILDE_KEYS, base) ? TILDE_KEYS[base] : undefined
  if (tildeNumber !== undefined) return `${ESC}[${tildeNumber};${mods}~`

  const namedCode = Object.hasOwn(KITTY_KEY_CODES, base) ? KITTY_KEY_CODES[base] : undefined
  if (namedCode !== undefined) return `${ESC}[${namedCode};${mods}u`
  const keyField = kittyBaseCode(base, (mask & 1) !== 0, (kittyFlags & 4) !== 0)
  if (keyField) return `${ESC}[${keyField};${mods}u`
  return null
}

const LEGACY_CTRL_C0: Record<string, string> = {
  '@': '\u0000',
  '`': '\u0000',
  ' ': '\u0000',
  '2': '\u0000',
  '[': '\u001b',
  '3': '\u001b',
  '\\': '\u001c',
  '4': '\u001c',
  ']': '\u001d',
  '5': '\u001d',
  '^': '\u001e',
  '6': '\u001e',
  _: '\u001f',
  '-': '\u001f',
  '/': '\u001f',
  '7': '\u001f',
}

const encodeLegacyModifiedKey = (
  normalized: string,
  applicationCursorKeys: boolean
): string | null => {
  const { mods: modNames, base } = splitKeyModifiers(normalized)
  if (modNames.length === 0) return null
  let hasCtrl = false
  let hasAlt = false
  let mask = 0
  for (const mod of modNames) {
    if (mod === 'ctrl' || mod === 'control') {
      hasCtrl = true
      mask |= 4
    } else if (mod === 'alt' || mod === 'opt' || mod === 'option' || mod === 'meta') {
      hasAlt = true
      mask |= 2
    } else if (mod === 'shift') {
      mask |= 1
    } else {
      // Super/Cmd/Win has no legacy terminal encoding.
      return null
    }
  }

  const csiMods = mask + 1
  const cursorFinal = CURSOR_KEYS[base]
  if (cursorFinal) {
    if (!hasAlt && csiMods === 2) {
      return applicationCursorKeys ? `${ESC}O${cursorFinal}` : `${ESC}[${cursorFinal}`
    }
    return `${ESC}[1;${csiMods}${cursorFinal}`
  }
  const tildeNumber = Object.hasOwn(TILDE_KEYS, base) ? TILDE_KEYS[base] : undefined
  if (tildeNumber !== undefined) return `${ESC}[${tildeNumber};${csiMods}~`
  const ss3Final = Object.hasOwn(SS3_FUNCTION_KEYS, base) ? SS3_FUNCTION_KEYS[base] : undefined
  if (ss3Final) return `${ESC}[1;${csiMods}${ss3Final}`

  const prefix = hasAlt ? ESC : ''
  if (base === 'enter' || base === 'return') {
    if (hasCtrl) return `${ESC}[27;${csiMods};13~`
    if (hasAlt) return `${ESC}\r`
    return null
  }
  if (base === 'backspace' || base === 'bs') {
    if (hasCtrl) return `${prefix}\b`
    if (hasAlt) return `${ESC}${DEL}`
    return null
  }
  if (base === 'tab') {
    if (hasAlt) return `${ESC}\t`
    return null
  }
  if (base === 'esc' || base === 'escape') {
    if (hasAlt) return `${ESC}${ESC}`
    return null
  }
  if (hasCtrl) {
    const ch = base === 'space' || base === 'spacebar' ? ' ' : base
    if (/^[a-z]$/.test(ch)) {
      const c0 = String.fromCharCode(ch.charCodeAt(0) - 96)
      return hasAlt ? `${ESC}${c0}` : c0
    }
    const mapped = Object.hasOwn(LEGACY_CTRL_C0, ch) ? LEGACY_CTRL_C0[ch] : undefined
    if (mapped !== undefined) return `${prefix}${mapped}`
    return null
  }
  if (hasAlt) {
    const ch = base === 'space' || base === 'spacebar' ? ' ' : base
    if ([...ch].length === 1 && (ch.codePointAt(0) ?? 0) >= 0x20) return `${ESC}${ch}`
  }
  return null
}

export const encodeTerminalKey = (
  key: string,
  applicationCursorKeys: boolean,
  kittyFlags = 0
): string => {
  if ([...key].length === 1) {
    const code = key.codePointAt(0) ?? 0
    if (code >= 0x20) return key
    if (key === '\r' || key === '\n' || key === '\t' || key === ESC) return key
  }
  const normalized = key.trim().toLowerCase().replace(/\s+/g, '')
  if (!normalized) throw new Error('Key cannot be empty')
  if (kittyFlags > 0) {
    const kitty = encodeKittyKey(normalized, kittyFlags)
    if (kitty) return kitty
  }
  const named = Object.hasOwn(NAMED_KEYS, normalized) ? NAMED_KEYS[normalized] : undefined
  if (named) return named
  const cursorFinal = CURSOR_KEYS[normalized]
  if (cursorFinal) {
    return applicationCursorKeys ? `${ESC}O${cursorFinal}` : `${ESC}[${cursorFinal}`
  }
  const legacy = encodeLegacyModifiedKey(normalized, applicationCursorKeys)
  if (legacy) return legacy
  throw new Error(`Unsupported key "${key}"`)
}

export const splitTerminalKeyChord = (key: string): string[] =>
  key.trim().split(/\s+/).filter(Boolean)

export const encodeTerminalKeySteps = (
  keys: readonly string[],
  applicationCursorKeys: boolean,
  kittyFlags = 0
): string[] =>
  keys
    .flatMap((key) => splitTerminalKeyChord(key))
    .map((step) => encodeTerminalKey(step, applicationCursorKeys, kittyFlags))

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

const isAgentBusyLines = (nonEmpty: string[]): boolean => {
  let sawInterruptHint = false
  for (let i = Math.max(0, nonEmpty.length - 12); i < nonEmpty.length; i += 1) {
    const line = nonEmpty[i] ?? ''
    if (isBusyActivityLine(line) || ESC_INTERRUPT_RE.test(line)) return true
    if (!sawInterruptHint && INTERRUPT_HINT_RE.test(line)) sawInterruptHint = true
  }
  return sawInterruptHint ? !isInteractiveDialogWithCancelFooter(nonEmpty) : false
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

const matchesPromptRegion = (
  nonEmpty: string[],
  capabilities: PresetCapabilities | null | undefined
): boolean => {
  if (capabilities?.prompt_ready) {
    return capabilities.prompt_ready.test(nonEmpty.slice(-15).join('\n'))
  }
  const lastThree = nonEmpty.slice(-3).join('\n')
  if (GENERIC_CLI_PROMPT_RE.test(lastThree)) return true
  const lastLine = nonEmpty[nonEmpty.length - 1] ?? ''
  if (POSIX_SHELL_PROMPT_RE.test(lastLine)) return true
  if (ZSH_PERCENT_PROMPT_RE.test(lastLine) && !/\d%\s*$/.test(lastLine)) return true
  return false
}

const isPromptReadyLines = (
  nonEmpty: string[],
  capabilities: PresetCapabilities | null | undefined,
  promptChecked = false
): boolean => {
  if (nonEmpty.length === 0 || !matchesPromptRegion(nonEmpty, capabilities)) return false
  const bottom = nonEmpty.slice(-12)
  for (const line of bottom) {
    if (INTERRUPT_HINT_RE.test(line)) return false
    if (BRAILLE_SPINNER_LINE_RE.test(line)) return false
    if (ACTIVE_PROGRESS_LINE_RE.test(line)) return false
  }
  return promptChecked || !detectInteractivePromptLines(nonEmpty)
}

export const analyzeRenderedScreen = (
  screen: string,
  capabilities: PresetCapabilities | null | undefined
): { prompt: InteractivePromptMatch | null; busy: boolean; ready: boolean } => {
  const nonEmpty = normalizeScreenLines(screen, { preRendered: true })
  const busyScreen = isAgentBusyLines(nonEmpty)
  const prompt = detectInteractivePromptLines(nonEmpty, busyScreen)
  const busy = busyScreen && !prompt
  const ready = !busy && !prompt && isPromptReadyLines(nonEmpty, capabilities, true)
  return { prompt, busy, ready }
}

const hasUnsubmittedPasteInInputBox = (screen: string, firstLineSnippet: string): boolean => {
  const bottom = normalizeScreenLines(screen, { preRendered: true }).slice(-8)
  const joined = bottom.join('\n')
  if (PASTE_ACK.test(joined)) return true
  if (firstLineSnippet.length >= 8) {
    for (const line of bottom) {
      if (/(?:^\s*[│┃]?\s*[>❯›]\s+)/.test(line) && line.includes(firstLineSnippet)) {
        return true
      }
    }
  }
  return false
}

interface PendingUserInput {
  data: string
  onWritten?: () => void
}

export class NodeInputWriter {
  private chain: Promise<unknown> = Promise.resolve()
  private submitDepth = 0
  private userInputSeq = 0
  private readonly pendingUserInput: PendingUserInput[] = []
  private drainWaiters: Array<() => void> = []

  constructor(
    private readonly target: WriterTarget,
    private readonly capabilities: PresetCapabilities | null
  ) {}

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task)
    this.chain = next.catch(() => undefined)
    return next
  }

  writeRaw(data: string) {
    if (this.target.isAlive()) this.target.write(data)
  }

  writeUserInput(data: string, onWritten?: () => void) {
    if (!data) return
    if (isTerminalProtocolReply(data)) {
      this.writeUserInputNow(data, onWritten)
      return
    }
    this.userInputSeq += 1
    if (this.submitDepth > 0) {
      this.pendingUserInput.push({ data, onWritten })
      return
    }
    this.writeUserInputNow(data, onWritten)
  }

  private writeUserInputNow(data: string, onWritten?: () => void) {
    if (!this.target.isAlive()) return
    this.target.write(data)
    onWritten?.()
  }

  private flushPendingUserInput() {
    if (this.submitDepth > 0 || this.pendingUserInput.length === 0) return
    const items = this.pendingUserInput.splice(0)
    if (!this.target.isAlive()) return
    for (const item of items) {
      this.writeUserInputNow(item.data, item.onWritten)
    }
  }

  private releaseSubmitSection() {
    this.submitDepth = Math.max(0, this.submitDepth - 1)
    this.flushPendingUserInput()
    if (
      this.submitDepth === 0 &&
      this.pendingUserInput.length === 0 &&
      this.drainWaiters.length > 0
    ) {
      const waiters = this.drainWaiters.splice(0)
      for (const wake of waiters) wake()
    }
  }

  private waitForSubmitDrain(timeoutMs = 3000): Promise<void> {
    if (this.submitDepth === 0 && this.pendingUserInput.length === 0) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const idx = this.drainWaiters.indexOf(finish)
        if (idx >= 0) this.drainWaiters.splice(idx, 1)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      this.drainWaiters.push(finish)
    })
  }

  private readRendered(): { text: string; preRendered: boolean } {
    const screen = this.target.getScreen?.()
    if (screen && screen.trim().length > 0) {
      return { text: screen, preRendered: true }
    }
    return { text: this.target.getTail(), preRendered: false }
  }

  async waitForPrompt(timeoutOrOptions: number | WaitForPromptOptions = 10000): Promise<void> {
    const opts: WaitForPromptOptions =
      typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions
    const timeoutMs = opts.timeoutMs ?? 10000
    const strictReady = opts.strictReady === true
    const settleMs = opts.settleMs ?? 0
    const startedAt = Date.now()
    const hasExplicitPromptRule = Boolean(this.capabilities?.prompt_ready)
    const softFallbackMs = strictReady ? 5500 : 3500
    let lastBlocker: string | null = null

    const reportBlocker = (next: string | null) => {
      if (next !== lastBlocker) {
        lastBlocker = next
        opts.onBlockerChange?.(next)
      }
    }

    while (this.target.isAlive()) {
      const { text, preRendered } = this.readRendered()
      const blocker = detectInteractiveBlocker(text, { preRendered })
      reportBlocker(blocker)

      if (!blocker && isPromptReady(text, this.capabilities, { preRendered })) {
        if (settleMs > 0) {
          const settleEnd = Date.now() + settleMs
          let interrupted = false
          while (Date.now() < settleEnd) {
            await sleep(Math.min(100, Math.max(20, settleEnd - Date.now())))
            if (!this.target.isAlive()) {
              throw new Error('Agent process exited before becoming ready')
            }
            const verify = this.readRendered()
            const verifyBlocker = detectInteractiveBlocker(verify.text, {
              preRendered: verify.preRendered,
            })
            if (verifyBlocker) {
              reportBlocker(verifyBlocker)
              interrupted = true
              break
            }
            if (
              !isPromptReady(verify.text, this.capabilities, { preRendered: verify.preRendered })
            ) {
              interrupted = true
              break
            }
          }
          if (interrupted) {
            await sleep(100)
            continue
          }
        }
        reportBlocker(null)
        return
      }

      const elapsed = Date.now() - startedAt
      if (elapsed >= timeoutMs) {
        if (blocker) {
          throw new Error(`等待终端确认超时（${blocker}），请在终端确认后重试发送接力`)
        }
        if (strictReady) {
          throw new Error('新会话启动超时，尚未检测到可输入提示符，请确认终端就绪后重试发送接力')
        }
        return
      }

      // Only fall back early on unknown/custom CLIs without a known prompt_ready rule,
      // and NEVER while an interactive trust/login/migration blocker or busy spinner is visible.
      if (!hasExplicitPromptRule && !blocker && elapsed >= softFallbackMs) {
        const busy = isAgentBusyScreen(text, { preRendered })
        const lines = normalizeScreenLines(text, { preRendered, lines: 20, maxBytes: 4096 })
        if (!busy && lines.length > 0) {
          reportBlocker(null)
          return
        }
      }

      await sleep(100)
    }
    throw new Error('Agent process exited before becoming ready')
  }

  async submitPrompt(text: string): Promise<void> {
    await this.enqueue(() => this.submitPromptNow(text))
  }

  async submitPromptNow(
    text: string,
    options: { verifySubmit?: boolean } = {}
  ): Promise<{ blockedBy: string | null }> {
    if (!this.target.isAlive()) throw new Error('Agent process is not running')
    if (options.verifySubmit) {
      const pre = this.readRendered()
      const preBlocker = detectInteractiveBlocker(pre.text, { preRendered: pre.preRendered })
      if (preBlocker) return { blockedBy: preBlocker }
    }
    const clean = text.replaceAll(PASTE_START, '').replaceAll(PASTE_END, '')
    const bracketed =
      this.capabilities?.paste_style === 'bracketed' ||
      this.target.isBracketedPasteEnabled?.() === true
    const baseline = this.target.getOutputLength()

    // Buffer human keystrokes only across paste -> ack -> Enter so they can neither splice into
    // the bracketed paste nor get stuck behind the post-submit verification wait.
    this.submitDepth += 1
    let beforeEnterLen = baseline
    let submitted = false
    try {
      if (!bracketed) {
        // Collapse newlines when bracketed paste is unavailable so multiline prompts are never
        // fragmented into multiple premature Enter submissions.
        const singleLine = clean.replace(/\r?\n+/g, '  ')
        this.target.write(singleLine)
        await sleep(150)
        if (!this.target.isAlive()) throw new Error('Agent process exited while submitting input')
        this.target.write('\r')
        submitted = true
        this.target.onPromptSubmitted?.(singleLine)
        return { blockedBy: null }
      }

      this.target.write(`${PASTE_START}${clean}${PASTE_END}`)
      const minDelay = Math.min(1200, Math.max(220, Math.ceil(clean.length / 5)))
      const ackDeadline = Date.now() + 2400
      const startedAt = Date.now()
      let acknowledgedAt: number | null = null
      let lastOutputLen = baseline
      let lastChangeAt = startedAt

      while (this.target.isAlive()) {
        if (options.verifySubmit) {
          const mid = this.readRendered()
          const midBlocker = detectInteractiveBlocker(mid.text, { preRendered: mid.preRendered })
          if (midBlocker) return { blockedBy: midBlocker }
        }
        const currentLen = this.target.getOutputLength()
        if (currentLen !== lastOutputLen) {
          lastOutputLen = currentLen
          lastChangeAt = Date.now()
        }
        const delta = this.target.getOutputSince(baseline)
        if (
          acknowledgedAt === null &&
          PASTE_ACK.test(summarizeTerminalTail(delta, { lines: 20 }))
        ) {
          acknowledgedAt = Date.now()
        }
        const now = Date.now()
        const elapsed = now - startedAt
        if (acknowledgedAt !== null && now - acknowledgedAt >= 100 && elapsed >= minDelay) {
          break
        }
        const outputSettled = lastOutputLen > baseline && now - lastChangeAt >= 140
        if (
          elapsed >= minDelay &&
          (outputSettled ||
            (clean.length < 1800 && elapsed >= minDelay + 120) ||
            now >= ackDeadline)
        ) {
          break
        }
        await sleep(40)
      }

      if (!this.target.isAlive()) throw new Error('Agent process exited while submitting input')
      if (options.verifySubmit) {
        const beforeCr = this.readRendered()
        const beforeCrBlocker = detectInteractiveBlocker(beforeCr.text, {
          preRendered: beforeCr.preRendered,
        })
        if (beforeCrBlocker) return { blockedBy: beforeCrBlocker }
      }
      beforeEnterLen = this.target.getOutputLength()
      this.target.write('\r')
      submitted = true
      this.target.onPromptSubmitted?.(clean)
    } finally {
      this.releaseSubmitSection()
    }

    if (submitted && bracketed && options.verifySubmit) {
      const seqAtEnter = this.userInputSeq
      const firstLine = (clean.split('\n').find((l) => l.trim().length > 0) ?? '')
        .trim()
        .slice(0, 24)
      await sleep(600)
      if (!this.target.isAlive()) return { blockedBy: null }
      const screen = this.target.getScreen?.() ?? ''
      const postBlocker = screen ? detectInteractiveBlocker(screen, { preRendered: true }) : null
      if (postBlocker) return { blockedBy: postBlocker }
      const busy = screen ? isAgentBusyScreen(screen, { preRendered: true }) : false
      const unchanged = this.target.getOutputLength() === beforeEnterLen
      if (!busy && (unchanged || (screen && hasUnsubmittedPasteInInputBox(screen, firstLine)))) {
        if (this.userInputSeq === seqAtEnter) {
          this.target.write('\r')
        }
        await sleep(500)
      }
    }
    return { blockedBy: null }
  }

  async interrupt(): Promise<void> {
    return this.enqueue(async () => {
      await this.waitForSubmitDrain()
      this.flushPendingUserInput()
      if (!this.target.isAlive()) return
      this.target.write('\u001b')
      await sleep(250)
    })
  }
}
