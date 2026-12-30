export const BRAILLE_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[⠀-⣿](?:\s|$)/
export const MOON_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[\u{1F311}-\u{1F318}]\s+·\s/u
export const ACTIVE_PROGRESS_LINE_RE =
  /^\s*(?:[│┃]\s*)?[·✢✳✶✻✽*●•◦○◐◓◑◒✦✧]\s+(?:[A-Z][A-Za-z0-9'-]*(?:\s+[A-Za-z0-9'./-]+){0,5})\s*(?:…|\.\.\.)(?:\s*\d+s)?(?:\s*\([^)]*\))?(?:\s*[│┃]\s*)?$/
export const BUSY_VERB_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?!Waiting for [^·\n]{0,80}\btimer\s*·)(?:[·✢✳✶✻✽*●•◦○◐◓◑◒▸▶✦✧]\s+)?(?:Generating|Running|Working|Thinking|Executing|Processing|Searching|Reading|Writing|Waiting|Compiling|Building|Testing|Installing|Fetching|Loading|Analyzing|Planning|Connecting|Retrying)\b[^\n]{0,64}(?:…|\.\.\.|\(\d+s|\s\d+s\b)/i
export const KIMI_QUEUE_FOOTER_RE = /^\s*(?:[│┃]\s*)?↑\s+to edit\s*·\s*ctrl-s to steer\b/i
export const TURN_DONE_LINE_RE = /^\s*(?:[│┃]\s*)?Worked for \d/i
export const INTERRUPTED_BOUNDARY_RE = /^\s*(?:[│┃]\s*)?(?:[⎿└↳]\s*)?Interrupted\b/i
export const ASSISTANT_PROSE_LINE_RE = /^\s*[⏺✻]\s+/
const GEMINI_PROSE_LINE_RE = /^\s*✦\s+/
const TERMINAL_STATUS_LINE_RE = /^\s*(?:[│┃]\s*)?(?:Error:\s|Turn stopped:\s)/

export const isTurnBoundaryLine = (line: string): boolean =>
  INTERRUPTED_BOUNDARY_RE.test(line) ||
  ASSISTANT_PROSE_LINE_RE.test(line) ||
  TURN_DONE_LINE_RE.test(line) ||
  GEMINI_PROSE_LINE_RE.test(line) ||
  TERMINAL_STATUS_LINE_RE.test(line)

export const ACTIVE_SPINNER_RE = new RegExp(
  `(?:${BRAILLE_SPINNER_LINE_RE.source}|${MOON_SPINNER_LINE_RE.source}|${ACTIVE_PROGRESS_LINE_RE.source}|${BUSY_VERB_LINE_RE.source}|${KIMI_QUEUE_FOOTER_RE.source})`,
  'u'
)

export const isLiveCancelSpinnerLine = (line: string): boolean =>
  BRAILLE_SPINNER_LINE_RE.test(line) &&
  /\besc to cancel\b/i.test(line) &&
  /(?:\d+s\b|…|\.\.\.)/.test(line)

export const isBusyActivityLine = (line: string): boolean =>
  BRAILLE_SPINNER_LINE_RE.test(line) ||
  MOON_SPINNER_LINE_RE.test(line) ||
  ACTIVE_PROGRESS_LINE_RE.test(line) ||
  BUSY_VERB_LINE_RE.test(line) ||
  KIMI_QUEUE_FOOTER_RE.test(line)

export const BARE_MOON_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[\u{1F311}-\u{1F318}]\s*$/u
export const KIMI_SWARM_STATUS_LINE_RE =
  /^\s*[\u{1F311}-\u{1F318}]\s+(?:Working|Thinking|Orchestrating|Prompting|Rate limited)\b[^\n]*(?:…|\.\.\.)/u

export const isComposerAdjacentBusyLine = (line: string): boolean =>
  MOON_SPINNER_LINE_RE.test(line) ||
  BARE_MOON_SPINNER_LINE_RE.test(line) ||
  KIMI_SWARM_STATUS_LINE_RE.test(line) ||
  KIMI_QUEUE_FOOTER_RE.test(line) ||
  ACTIVE_PROGRESS_LINE_RE.test(line) ||
  BUSY_VERB_LINE_RE.test(line) ||
  isLiveCancelSpinnerLine(line)

export const AGENT_SWARM_HEADER_LINE_RE = /^\s*─\s+Agent Swarm\s+─/
export const AGENT_SWARM_PANEL_LINE_RE = /^\s*(?:─\s+Agent Swarm\s+─|\d{3}\s+\[[⠀-⣿]+\])/u
const AGENT_SWARM_FINISHED_LINE_RE = /^\s*[✓✗⊘]\s+(?:Completed|Failed|Aborted|Cancelled)\.(?:\s|$)/u

export const isCompletedTurnLine = (line: string): boolean =>
  TURN_DONE_LINE_RE.test(line) || AGENT_SWARM_FINISHED_LINE_RE.test(line)

export const recentActivityStart = (lines: string[]): number => {
  const start = Math.max(0, lines.length - 12)
  for (let i = lines.length - 1; i >= start; i -= 1) {
    if (isCompletedTurnLine(lines[i] ?? '')) return i + 1
  }
  return start
}

const KIMI_AGENTS_BADGE_RE = /\[[1-9]\d*\s+([^\]…]{1,14})(…|\])/g
const KIMI_AGENTS_RUNNING = ['agent running', 'agents running']

const hasRunningAgentsBadge = (line: string): boolean => {
  for (const match of line.matchAll(KIMI_AGENTS_BADGE_RE)) {
    const text = (match[1] ?? '').trim().toLowerCase()
    if (!text) continue
    const matched =
      match[2] === ']'
        ? KIMI_AGENTS_RUNNING.includes(text)
        : KIMI_AGENTS_RUNNING.some((state) => state.startsWith(text))
    if (matched) return true
  }
  return false
}

const isLiveKimiTurnLine = (line: string): boolean =>
  AGENT_SWARM_PANEL_LINE_RE.test(line) ||
  MOON_SPINNER_LINE_RE.test(line) ||
  BARE_MOON_SPINNER_LINE_RE.test(line) ||
  KIMI_SWARM_STATUS_LINE_RE.test(line)

export const hasLiveTurnChromeAboveComposer = (
  nonEmpty: string[],
  composerTop: number,
  composerBottom: number
): boolean => {
  if (composerTop < 0 || !/^\s*[╭┌]/.test(nonEmpty[composerTop] ?? '')) return false
  const hasAgentsBadge =
    composerBottom >= 0 && hasRunningAgentsBadge(nonEmpty[composerBottom + 1] ?? '')
  for (let i = composerTop - 1; i >= 0; i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (isTurnBoundaryLine(line) || AGENT_SWARM_FINISHED_LINE_RE.test(line)) return false
    if (isLiveKimiTurnLine(line) || (hasAgentsBadge && isBusyActivityLine(line))) return true
  }
  return false
}
