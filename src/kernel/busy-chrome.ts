export const BRAILLE_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[⠀-⣿](?:\s|$)/
// Kimi Code fullscreen shows a moon-phase spinner (`🌑 · Tip: …`) above the composer while busy.
export const MOON_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[\u{1F311}-\u{1F318}]\s+·\s/u
export const ACTIVE_PROGRESS_LINE_RE =
  /^\s*(?:[│┃]\s*)?[·✢✳✶✻✽*●•◦○◐◓◑◒✦✧]\s+(?:[A-Z][A-Za-z0-9'-]*(?:\s+[A-Za-z0-9'./-]+){0,5})\s*(?:…|\.\.\.)(?:\s*\d+s)?(?:\s*\([^)]*\))?(?:\s*[│┃]\s*)?$/
// Exclude agy's idle background timer in its last minute ("Waiting for 1h timer · 45s left") for
// every consumer (busy detection, ACTIVE_SPINNER_RE, dialog scan).
export const BUSY_VERB_LINE_RE =
  /^\s*(?:[│┃]\s*)?(?!Waiting for [^·\n]{0,80}\btimer\s*·)(?:[·✢✳✶✻✽*●•◦○◐◓◑◒▸▶✦✧]\s+)?(?:Generating|Running|Working|Thinking|Executing|Processing|Searching|Reading|Writing|Waiting|Compiling|Building|Testing|Installing|Fetching|Loading|Analyzing|Planning|Connecting|Retrying)\b[^\n]{0,64}(?:…|\.\.\.|\(\d+s|\s\d+s\b)/i
// While a turn runs with queued messages, Kimi replaces its spinner with a queue panel whose
// footer ("↑ to edit · ctrl-s to steer immediately") still means the turn is live and steerable.
export const KIMI_QUEUE_FOOTER_RE = /^\s*(?:[│┃]\s*)?↑\s+to edit\s*·\s*ctrl-s to steer\b/i
// Turn-end boundaries that stop upward busy scans above a composer.
export const TURN_DONE_LINE_RE = /^\s*(?:[│┃]\s*)?Worked for \d/i
export const INTERRUPTED_BOUNDARY_RE = /^\s*(?:[│┃]\s*)?(?:[⎿└↳]\s*)?Interrupted\b/i
export const ASSISTANT_PROSE_LINE_RE = /^\s*[⏺✻]\s+/
const GEMINI_PROSE_LINE_RE = /^\s*✦\s+/

export const isTurnBoundaryLine = (line: string): boolean =>
  INTERRUPTED_BOUNDARY_RE.test(line) ||
  ASSISTANT_PROSE_LINE_RE.test(line) ||
  TURN_DONE_LINE_RE.test(line) ||
  GEMINI_PROSE_LINE_RE.test(line)

export const ACTIVE_SPINNER_RE = new RegExp(
  `(?:${BRAILLE_SPINNER_LINE_RE.source}|${MOON_SPINNER_LINE_RE.source}|${ACTIVE_PROGRESS_LINE_RE.source}|${BUSY_VERB_LINE_RE.source}|${KIMI_QUEUE_FOOTER_RE.source})`,
  'u'
)

// Gemini / Qwen / agy live spinner row (`⠋ Thinking… (esc to cancel, 12s)`); unlike a dismissed
// dialog's "Esc to cancel" footer, it carries a Braille spinner and a running duration.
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

// Live busy chrome drawn directly above a boxed composer, however tall a multi-line draft grows.
// Bare Braille is excluded so child-script residue right above an idle composer cannot pin it busy.
export const isComposerAdjacentBusyLine = (line: string): boolean =>
  MOON_SPINNER_LINE_RE.test(line) ||
  KIMI_QUEUE_FOOTER_RE.test(line) ||
  ACTIVE_PROGRESS_LINE_RE.test(line) ||
  BUSY_VERB_LINE_RE.test(line) ||
  isLiveCancelSpinnerLine(line)
