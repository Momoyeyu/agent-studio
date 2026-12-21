import type { PresetCapabilities } from './types.ts'

export interface BackgroundActivityMatch {
  brand: string
  line: string
}

interface ComposerRegion {
  top: number
  bottom: number
}

type BrandMatcher = (region: {
  above: string[]
  below: string[]
  adjacentAbove: string[]
}) => string | null

const MAX_COMPOSER_SEARCH_ROWS = 20
const MAX_BELOW_ROWS = 16
const CLAUDE_ABOVE_ROWS = 2
const CODEX_ABOVE_ROWS = 1
const GEMINI_ABOVE_ROWS = 2

const BOX_TOP_RE = /^\s*[╭┌├][─━]{2,}[╮┐┤]\s*$/
const BOX_BOTTOM_RE = /^\s*[╰└][─━]{2,}[╯┘]\s*$/
const RULE_RE = /^\s*[─━]{4,}\s*$/
const RULE_TOP_RE = /^\s*[─━]{4,}(?:\s+\S.*\s[─━]{2,})?\s*$/
const BLOCK_TOP_RE = /^\s*▄{4,}\s*$/
const BLOCK_BOTTOM_RE = /^\s*▀{4,}\s*$/
const OPENCODE_BOTTOM_RE = /^\s*╹[▀─]{4,}(?:\s|$)/
const COMPOSER_PROMPT_RE = /^\s*(?:[│┃]\s*)?(?:✨\s*)?[>❯›](?:\s|$)/
const BARE_PROMPT_RE = /^\s*[›❯>](?:\s|$)/
const NUMBERED_OPTION_RE = /^\s*(?:[│┃]\s*)?[❯›➤]\s+\d+[.)]\s/
const CLAUDE_PROSE_RE = /^\s*[⏺●]\s/

// Claude Code: only the nearest row above the composer counts — the current turn's status row
// (`<spinner> <Verb> for <dur> [· done <time>] · <list> still running`, `done <time> · <list> still
// running`, or `<spinner> Waiting for N background agent(s)/dynamic workflow(s) to finish`), plus its
// immediate soft-wrapped continuation on narrow panes. Any other row above (⏺/● prose, ⎿ completion
// output, banners, a newer turn summary) means earlier `still running` rows are stale. Below the
// composer, match mode badges (`· 1 shell`, `1 shell, 1 monitor · ↓ to manage`, clipped `· 1 mon…`)
// and live subagent rows (`◯ … 1m 4s · ↓ 12.3k tokens`, `○ … waiting on 2 shells · …`). Static
// `← N agent` is excluded: it counts finished agents too on Claude ≥2.1.284.
const CLAUDE_SPINNER = '[·✢✳✶✻✽*]'
const CLAUDE_DURATION = '\\d+(?:h|m|s)(?:\\s*\\d+[ms])?'
const CLAUDE_STATUS_ROW_RE = new RegExp(
  `^\\s*(?:${CLAUDE_SPINNER}\\s+\\S[^·\\n]*\\bfor\\s+${CLAUDE_DURATION}\\b|(?:${CLAUDE_SPINNER}\\s+)?done\\s+\\d{1,2}:\\d{2})`,
  'i'
)
const CLAUDE_BADGE_WORDS = [
  'shell',
  'shells',
  'monitor',
  'monitors',
  'local agent',
  'local agents',
  'background task',
  'background tasks',
] as const
const CLAUDE_BADGE_ITEM = '[1-9]\\d*\\s+(?:shells?|monitors?|local\\s+agents?|background\\s+tasks?)'
const CLAUDE_BADGE_LIST = `${CLAUDE_BADGE_ITEM}(?:\\s*,\\s*${CLAUDE_BADGE_ITEM})*`
const CLAUDE_STILL_RUNNING_RE = new RegExp(
  `(?:^|·)\\s*${CLAUDE_BADGE_LIST}\\s+still\\s+running\\b`,
  'i'
)
const CLAUDE_WRAPPED_TAIL_RE = new RegExp(
  `^\\s*(?:·\\s*)?(?:${CLAUDE_BADGE_LIST}\\b|still\\s+running\\b)`,
  'i'
)
const CLAUDE_WAITING_AGENTS_RE = new RegExp(
  `^\\s*${CLAUDE_SPINNER}\\s+Waiting for [1-9]\\d*\\s+(?:background\\s+agents?|dynamic\\s+workflows?)\\s+to\\s+finish(?:…|\\.\\.\\.)?\\s*$`,
  'i'
)
export const isClaudeWaitingStatus = (line: string): boolean => CLAUDE_WAITING_AGENTS_RE.test(line)
const CLAUDE_FOOTER_TOKEN_RE = /((?:^|·)\s*[1-9]\d*\s+([^·…,]{1,16}?))(…|(?=\s*(?:·|,|$)))/gi
const CLAUDE_AGENT_ROW_RE =
  /^\s*[◯○]\uFE0E?\s+\S.*(?:\s\d+(?:h|m|s)(?:\s*\d+[ms])?\b|\s·\s↓\s*[\d.]+[kKmM]?\s+tokens\b|\swaiting\s+on\s+[1-9]\d*\s+(?:shells?|tasks?|monitors?|agents?)\b)/i

// Kimi Code: status row below the composer shows `[N task(s) running]` / `[N agent(s) running]`,
// clipped with `…` at narrow widths (e.g. `[1 task ru…`, `[1 agen…`, `[1 t…`).
const KIMI_BADGE_STATES = [
  'task running',
  'tasks running',
  'agent running',
  'agents running',
] as const
const KIMI_BADGE_TOKEN_RE = /(\[[1-9]\d*\s+([^\]…]{1,16}))(…|\])/g

// Codex CLI (`unified_exec`): 1 non-empty row above the idle `›` composer; hard-clipped without ellipsis.
const CODEX_BG_TERMINAL_RE = /^\s*[1-9]\d*\s+background\s+terminals?\s+running(?:\s*·.*|\s*)$/

// Gemini CLI (`ContextSummaryDisplay`): `N Background process(es)` as the last StatusRow item right
// above the input box — after ` · `, right-aligned after padding, or alone on its own (wrapped) row.
const GEMINI_BG_PROCESS_RE = /(?:^\s*|\s·\s|\s{2,})[1-9]\d*\s+Background\s+process(?:es)?\s*$/
const GEMINI_WRAP_FRAGMENT_RE =
  /^\s*(?:·\s*)?(?:[1-9]\d*\s+)?(?:Background(?:\s+process(?:es)?)?|process(?:es)?)\s*$/

// Qwen Code: footer pill (` · 1 shell, 1 local agent`, Ink-clipped `· 1 shel…`/`· 1 mo…`; excludes
// `N task(s) done` / paused) and LiveAgentPanel running rows (`○︎ … ▶ 5s`, nested `↳ `, selected `▸ `).
const QWEN_PILL_WORDS = [
  'shell',
  'shells',
  'local agent',
  'local agents',
  'monitor',
  'monitors',
  'workflow',
  'workflows',
  'dream',
  'dreams',
] as const
const QWEN_PILL_TOKEN_RE = /((?:^|·)\s*[1-9]\d*\s+([^·…,]{1,12}?))(…|(?=\s*(?:·|,|$|\s{2,})))/gi
const QWEN_LIVE_AGENT_ROW_RE = /^\s*(?:▸\s+)?(?:[├└│↳]\s*)*○\uFE0E?\s+\S.*\s▶\s*\d/

// OpenCode V2: `↓ N subagent(s) · M shell(s)` on the footer row below the `╹▀▀▀` composer edge.
const OPENCODE_FOOTER_RE =
  /(?:^|\s)↓\s+[1-9]\d*\s+(?:subagents?|shells?|scripts?|images?|videos?)\b/

// Antigravity CLI (`agy`): active-items tray rows (excluding terminal states) and status-line counts.
const AGY_TRAY_ROW_RE = /^\s*●\s+(?:Agent\(|Swarm\(|\[\d{2}:\d{2}:\d{2}\]\s+\S.*\brunning\b)/
const AGY_TERMINAL_STATE_RE =
  /(?:^|[·\s])(?:finished|done|completed|failed|cancelled|canceled|stopped|error)(?=\s*(?:·|$))/i
const AGY_STATUS_COUNT_RE = /(?:^|·)\s*[1-9]\d*\s+(?:subagents?|tasks?)(?:\(s\))?(?=\s*(?:·|$))/i
const AGY_TIMER_RE = /\bWaiting for [^·\n]{1,80}\btimer\s*·/i

const isComposerPrompt = (line: string | undefined): boolean =>
  Boolean(line) && COMPOSER_PROMPT_RE.test(line ?? '') && !NUMBERED_OPTION_RE.test(line ?? '')

const matchBoxTop = (nonEmpty: string[], bottom: number, isBox: boolean): number => {
  for (let top = bottom - 1; top >= Math.max(0, bottom - 5); top -= 1) {
    const topLine = nonEmpty[top] ?? ''
    const matched = isBox
      ? BOX_TOP_RE.test(topLine)
      : RULE_TOP_RE.test(topLine) || BLOCK_TOP_RE.test(topLine)
    if (!matched) continue
    // A composer never contains another horizontal rule; stop so trays between rules stay below.
    if (!isComposerPrompt(nonEmpty[top + 1])) return -1
    return top
  }
  return -1
}

const findComposerRegion = (nonEmpty: string[]): ComposerRegion | null => {
  const lastIdx = nonEmpty.length - 1
  const minBottom = Math.max(1, lastIdx - MAX_COMPOSER_SEARCH_ROWS)
  for (let bottom = lastIdx; bottom >= minBottom; bottom -= 1) {
    const line = nonEmpty[bottom] ?? ''
    if (OPENCODE_BOTTOM_RE.test(line)) {
      for (let top = bottom - 1; top >= Math.max(0, bottom - 6); top -= 1) {
        if (/^\s*┃/.test(nonEmpty[top] ?? '')) return { top, bottom }
      }
      continue
    }
    const isBox = BOX_BOTTOM_RE.test(line)
    if (!isBox && !RULE_RE.test(line) && !BLOCK_BOTTOM_RE.test(line)) continue
    const top = matchBoxTop(nonEmpty, bottom, isBox)
    if (top >= 0) return { top, bottom }
  }
  for (let i = lastIdx; i >= Math.max(0, lastIdx - 4); i -= 1) {
    const line = nonEmpty[i] ?? ''
    if (BARE_PROMPT_RE.test(line) && !NUMBERED_OPTION_RE.test(line)) return { top: i, bottom: i }
  }
  return null
}

const firstMatch = (lines: string[], test: (line: string) => boolean): string | null =>
  lines.find((line) => test(line.trimEnd())) ?? null

// Match `<count> <label>` tokens against a whitelist: exact when complete, prefix when clipped by `…`.
const hasWhitelistedToken = (line: string, tokenRe: RegExp, words: readonly string[]): boolean => {
  for (const match of line.matchAll(tokenRe)) {
    const text = (match[2] ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    if (!text) continue
    if (match[3] === '…') {
      if (words.some((word) => word.startsWith(text))) return true
    } else if (words.includes(text)) {
      return true
    }
  }
  return false
}

const matchClaudeAbove = (above: string[], adjacentAbove: string[]): string | null => {
  const last = (above.at(-1) ?? '').trimEnd()
  if (!last || CLAUDE_PROSE_RE.test(last)) return null
  if (isClaudeWaitingStatus(last) && adjacentAbove.some((line) => line.trimEnd() === last)) {
    return last
  }
  if (CLAUDE_STATUS_ROW_RE.test(last)) {
    return CLAUDE_STILL_RUNNING_RE.test(last) ? last : null
  }
  const prev = (above.at(-2) ?? '').trimEnd()
  const first = adjacentAbove.at(-2)?.trimEnd()
  const continuation = adjacentAbove.at(-1)?.trimStart()
  if (first?.trim() && continuation) {
    // A soft wrap can split a word, while an explicit wrap can start at a word boundary.
    const joined = `${first}${continuation}`
    if (isClaudeWaitingStatus(joined)) return joined
    const joinedAtWord = `${first} ${continuation}`
    if (isClaudeWaitingStatus(joinedAtWord)) return joinedAtWord
  }
  if (prev && CLAUDE_STATUS_ROW_RE.test(prev) && CLAUDE_WRAPPED_TAIL_RE.test(last)) {
    const joined = `${prev} ${last}`
    return CLAUDE_STILL_RUNNING_RE.test(joined) ? joined : null
  }
  return null
}

const matchClaude: BrandMatcher = ({ above, below, adjacentAbove }) =>
  matchClaudeAbove(above, adjacentAbove) ??
  firstMatch(
    below,
    (line) =>
      hasWhitelistedToken(line, CLAUDE_FOOTER_TOKEN_RE, CLAUDE_BADGE_WORDS) ||
      CLAUDE_AGENT_ROW_RE.test(line)
  )

const matchGeminiAbove = (above: string[]): string | null => {
  const last = (above.at(-1) ?? '').trimEnd()
  if (!last) return null
  if (GEMINI_BG_PROCESS_RE.test(last)) return last
  const prev = (above.at(-2) ?? '').trimEnd()
  if (prev && GEMINI_WRAP_FRAGMENT_RE.test(last)) {
    const joined = `${prev} ${last}`
    if (GEMINI_BG_PROCESS_RE.test(joined)) return joined
  }
  return null
}

export const SUPPORTED_BACKGROUND_ACTIVITY_BRANDS = [
  'claude',
  'kimi',
  'codex',
  'gemini',
  'qwen',
  'opencode',
  'agy',
] as const

type SupportedBrand = (typeof SUPPORTED_BACKGROUND_ACTIVITY_BRANDS)[number]

const BRAND_MATCHERS: Record<SupportedBrand, BrandMatcher> = {
  claude: matchClaude,
  kimi: ({ below }) =>
    firstMatch(below, (line) => hasWhitelistedToken(line, KIMI_BADGE_TOKEN_RE, KIMI_BADGE_STATES)),
  codex: ({ above }) => firstMatch(above, (line) => CODEX_BG_TERMINAL_RE.test(line)),
  gemini: ({ above }) => matchGeminiAbove(above),
  qwen: ({ below }) =>
    firstMatch(
      below,
      (line) =>
        hasWhitelistedToken(line, QWEN_PILL_TOKEN_RE, QWEN_PILL_WORDS) ||
        QWEN_LIVE_AGENT_ROW_RE.test(line)
    ),
  opencode: ({ below }) => firstMatch(below.slice(0, 2), (line) => OPENCODE_FOOTER_RE.test(line)),
  agy: ({ below }) =>
    firstMatch(
      below,
      (line) =>
        (AGY_TRAY_ROW_RE.test(line) && !AGY_TERMINAL_STATE_RE.test(line)) ||
        AGY_STATUS_COUNT_RE.test(line) ||
        AGY_TIMER_RE.test(line)
    ),
}

const isSupportedBrand = (brand: string): brand is SupportedBrand =>
  Object.hasOwn(BRAND_MATCHERS, brand)

const ABOVE_ROWS_BY_BRAND: Record<string, number> = {
  claude: CLAUDE_ABOVE_ROWS,
  codex: CODEX_ABOVE_ROWS,
  gemini: GEMINI_ABOVE_ROWS,
}

// Detect live background work (background shells/tasks/subagents) from the persistent chrome rows
// adjacent to an idle composer. Scrollback above the bounded window is never scanned, and unknown
// CLIs return null so they are never kept awake by guesswork.
export const detectBackgroundActivity = (
  viewportText: string,
  capabilities: Pick<PresetCapabilities, 'brand'> | null | undefined
): BackgroundActivityMatch | null => {
  const brand = capabilities?.brand
  if (!brand || !isSupportedBrand(brand)) return null
  const matcher = BRAND_MATCHERS[brand]
  const rows = viewportText.split('\n')
  const rowIndices: number[] = []
  const nonEmpty = rows.filter((line, i) => {
    if (!line.trim()) return false
    rowIndices.push(i)
    return true
  })
  const composer = findComposerRegion(nonEmpty)
  if (!composer) return null
  const aboveRows = ABOVE_ROWS_BY_BRAND[brand] ?? 0
  const above =
    aboveRows > 0 ? nonEmpty.slice(Math.max(0, composer.top - aboveRows), composer.top) : []
  const below = nonEmpty.slice(composer.bottom + 1, composer.bottom + 1 + MAX_BELOW_ROWS)
  const topRow = rowIndices[composer.top] ?? 0
  const adjacentAbove = rows.slice(Math.max(0, topRow - aboveRows), topRow)
  const line = matcher({ above, below, adjacentAbove })
  return line ? { brand, line: line.trim() } : null
}

export const hasBackgroundActivity = (
  viewportText: string,
  capabilities: Pick<PresetCapabilities, 'brand'> | null | undefined
): boolean => detectBackgroundActivity(viewportText, capabilities) !== null
