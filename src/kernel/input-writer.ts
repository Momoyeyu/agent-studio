import { isTerminalProtocolReply } from '../shared/terminal.ts'
import type { NodeInteractionKind, PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'

export {
  encodeTerminalKey,
  encodeTerminalKeySteps,
  splitTerminalKeyChord,
} from './terminal-keys.ts'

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
  onPromptSubmitted?: (text: string, meta?: { autoRecovery?: boolean }) => void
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

interface DialogScan {
  sawDialogCue: boolean
  sawStrongDialogCue: boolean
  sawPickerCue: boolean
  sawSiblingOption: boolean
  shortNumberedOptions: number
  menuCursorIndex: number
  best: { kind: NodeInteractionKind; priority: number; index: number } | null
}

const considerPrompt = (
  scan: DialogScan,
  kind: NodeInteractionKind,
  priority: number,
  index: number
) => {
  if (!scan.best || priority > scan.best.priority) {
    scan.best = { kind, priority, index }
  }
}

const isHardScanBoundary = (line: string): boolean =>
  STUDIO_MESSAGE_BOUNDARY_RE.test(line) ||
  IDLE_HINT_RE.test(line) ||
  ESC_INTERRUPT_RE.test(line) ||
  ACTIVE_SPINNER_RE.test(line) ||
  BARE_INPUT_PROMPT_RE.test(line)

const noteBoxBorder = (line: string, depth: number, scan: DialogScan): void => {
  if (HORIZONTAL_BOX_BORDER_RE.test(line)) {
    if (depth <= 14) {
      scan.sawDialogCue = true
      scan.sawStrongDialogCue = true
    }
  } else if (
    scan.sawStrongDialogCue &&
    BOX_BORDER_RE.test(line) &&
    !TIP_OR_TOOL_SUBLINE_RE.test(line)
  ) {
    if (depth <= 14) scan.sawDialogCue = true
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
  if (/^\s*>\s+\S/.test(line)) {
    return HORIZONTAL_RULE_RE.test(below) || HORIZONTAL_RULE_RE.test(above) || depth <= 2
  }
  if (!COMPOSER_LINE_RE.test(line) || NUMBERED_CURSOR_RE.test(line)) return false
  const optionText = line.replace(/^\s*(?:[│┃]\s*)?[❯›➤>]\s+/, '')
  return (
    HORIZONTAL_RULE_RE.test(below) ||
    HORIZONTAL_RULE_RE.test(above) ||
    (!scan.sawPickerCue &&
      !scan.sawSiblingOption &&
      (BOXED_GT_COMPOSER_RE.test(line) ||
        BOX_BORDER_RE.test(below) ||
        BOX_BORDER_RE.test(above))) ||
    (!scan.sawDialogCue && !scan.sawSiblingOption && !OPTION_LIKE_LINE_RE.test(optionText))
  )
}

const hasDialogContextAbove = (recent: string[], i: number): boolean =>
  recent
    .slice(Math.max(0, i - 14), i)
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
  scan: DialogScan
): boolean => {
  const line = recent[i] ?? ''
  const hasMenuContext =
    scan.sawStrongDialogCue ||
    (scan.sawDialogCue && scan.sawSiblingOption) ||
    (scan.sawSiblingOption && scan.shortNumberedOptions >= 2)

  if (hasMenuContext && TRUST_BLOCKER_RE.test(line)) considerPrompt(scan, 'trust', 6, i)
  if (hasMenuContext && MIGRATION_BLOCKER_RE.test(line)) considerPrompt(scan, 'migration', 5, i)
  if (QUESTION_STRONG_RE.test(line)) {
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
  if (scan.sawDialogCue && QUESTION_CUE_RE.test(line)) {
    scan.sawPickerCue = true
    considerPrompt(scan, 'question', 2.5, i)
  }
  if (scan.sawDialogCue && QUESTION_HEADER_RE.test(line)) considerPrompt(scan, 'question', 2.5, i)
  if (depth <= 5 && YES_NO_PROMPT_RE.test(line)) {
    const kind = /allow|proceed|run|execute|delete|overwrite|install|continue/i.test(line)
      ? 'permission'
      : 'question'
    considerPrompt(scan, kind, 3, i)
  }
  if (PICKER_BLOCKER_RE.test(line)) {
    scan.sawDialogCue = true
    scan.sawStrongDialogCue = true
    scan.sawPickerCue = true
    considerPrompt(scan, 'modal', 1, i)
  } else if (ESC_TO_CANCEL_RE.test(line)) {
    const dialogAbove = hasDialogContextAbove(recent, i)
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
  const lastLine = recent[lastIndex] ?? ''
  if (
    (POSIX_SHELL_PROMPT_RE.test(lastLine) || ZSH_PERCENT_PROMPT_RE.test(lastLine)) &&
    !YES_NO_PROMPT_RE.test(lastLine)
  ) {
    return null
  }

  const scan: DialogScan = {
    sawDialogCue: false,
    sawStrongDialogCue: false,
    sawPickerCue: false,
    sawSiblingOption: false,
    shortNumberedOptions: 0,
    menuCursorIndex: -1,
    best: null,
  }

  for (let i = lastIndex; i >= Math.max(0, lastIndex - 22); i -= 1) {
    const line = recent[i] ?? ''
    const depth = lastIndex - i
    if (isHardScanBoundary(line)) break
    noteBoxBorder(line, depth, scan)
    if (isComposerBoundary(recent, i, depth, scan)) break
    if (matchDialogPrompt(recent, i, depth, scan)) break
    noteOptionLine(line, i, scan)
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

export const detectInteractiveBlocker = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): string | null => detectInteractivePrompt(screenOrRaw, options)?.label ?? null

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
  capabilities: PresetCapabilities | null | undefined
): boolean => {
  if (nonEmpty.length === 0 || !matchesPromptRegion(nonEmpty, capabilities)) return false
  const bottom = nonEmpty.slice(-12)
  for (const line of bottom) {
    if (INTERRUPT_HINT_RE.test(line)) return false
    if (BRAILLE_SPINNER_LINE_RE.test(line)) return false
    if (ACTIVE_PROGRESS_LINE_RE.test(line)) return false
  }
  return !detectInteractivePromptLines(nonEmpty)
}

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

  private currentBlocker(): string | null {
    const { text, preRendered } = this.readRendered()
    return detectInteractiveBlocker(text, { preRendered })
  }

  private async waitForPasteAck(
    clean: string,
    baseline: number,
    verifySubmit: boolean | undefined
  ): Promise<{ blockedBy: string | null }> {
    const minDelay = Math.min(1200, Math.max(220, Math.ceil(clean.length / 5)))
    const startedAt = Date.now()
    const ackDeadline = startedAt + 2400
    let acknowledgedAt: number | null = null
    let lastOutputLen = baseline
    let lastChangeAt = startedAt

    while (this.target.isAlive()) {
      if (verifySubmit) {
        const blockedBy = this.currentBlocker()
        if (blockedBy) return { blockedBy }
      }
      const currentLen = this.target.getOutputLength()
      if (currentLen !== lastOutputLen) {
        lastOutputLen = currentLen
        lastChangeAt = Date.now()
      }
      const delta = this.target.getOutputSince(baseline)
      if (acknowledgedAt === null && PASTE_ACK.test(summarizeTerminalTail(delta, { lines: 20 }))) {
        acknowledgedAt = Date.now()
      }
      const now = Date.now()
      const elapsed = now - startedAt
      if (acknowledgedAt !== null && now - acknowledgedAt >= 100 && elapsed >= minDelay) break
      const outputSettled = lastOutputLen > baseline && now - lastChangeAt >= 140
      if (
        elapsed >= minDelay &&
        (outputSettled || (clean.length < 1800 && elapsed >= minDelay + 120) || now >= ackDeadline)
      ) {
        break
      }
      await sleep(40)
    }
    return { blockedBy: null }
  }

  private async verifySubmittedPaste(
    clean: string,
    beforeEnterLen: number
  ): Promise<{ blockedBy: string | null }> {
    const seqAtEnter = this.userInputSeq
    const firstLine = (clean.split('\n').find((l) => l.trim().length > 0) ?? '').trim().slice(0, 24)
    await sleep(600)
    if (!this.target.isAlive()) return { blockedBy: null }
    const screen = this.target.getScreen?.() ?? ''
    const postBlocker = screen ? detectInteractiveBlocker(screen, { preRendered: true }) : null
    if (postBlocker) return { blockedBy: postBlocker }
    const busy = screen ? isAgentBusyScreen(screen, { preRendered: true }) : false
    const unchanged = this.target.getOutputLength() === beforeEnterLen
    if (!busy && (unchanged || (screen && hasUnsubmittedPasteInInputBox(screen, firstLine)))) {
      if (this.userInputSeq === seqAtEnter) this.target.write('\r')
      await sleep(500)
    }
    return { blockedBy: null }
  }

  async submitPromptNow(
    text: string,
    options: { verifySubmit?: boolean; autoRecovery?: boolean } = {}
  ): Promise<{ blockedBy: string | null }> {
    if (!this.target.isAlive()) throw new Error('Agent process is not running')
    if (options.verifySubmit) {
      const preBlocker = this.currentBlocker()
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
        this.target.onPromptSubmitted?.(singleLine, { autoRecovery: options.autoRecovery })
        return { blockedBy: null }
      }

      this.target.write(`${PASTE_START}${clean}${PASTE_END}`)
      const ack = await this.waitForPasteAck(clean, baseline, options.verifySubmit)
      if (ack.blockedBy) return ack
      if (!this.target.isAlive()) throw new Error('Agent process exited while submitting input')
      if (options.verifySubmit) {
        const beforeCrBlocker = this.currentBlocker()
        if (beforeCrBlocker) return { blockedBy: beforeCrBlocker }
      }
      beforeEnterLen = this.target.getOutputLength()
      this.target.write('\r')
      submitted = true
      this.target.onPromptSubmitted?.(clean, { autoRecovery: options.autoRecovery })
    } finally {
      this.releaseSubmitSection()
    }

    if (submitted && bracketed && options.verifySubmit) {
      return this.verifySubmittedPaste(clean, beforeEnterLen)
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
