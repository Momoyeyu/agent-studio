import type { PresetCapabilities } from './types.ts'

export interface BackgroundActivityMatch {
  brand: string
  line: string
}

interface ComposerRegion {
  top: number
  bottom: number
}

type BrandMatcher = (region: { above: string[]; below: string[] }) => string | null

const MAX_COMPOSER_SEARCH_ROWS = 20
const MAX_BELOW_ROWS = 16
const CLAUDE_ABOVE_ROWS = 3
const CODEX_ABOVE_ROWS = 1
const GEMINI_ABOVE_ROWS = 4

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

// Claude Code: only the current turn's status row directly above the composer (`✻ … done … · N shell(s)
// still running` or `<spinner> Waiting for N background agent(s)/dynamic workflow(s) to finish`) counts,
// so quoted/stale lines from earlier turns never block. Below the composer, match mode badges
// (`· 1 shell`, `1 shell, 1 monitor · ↓ to manage`, `· 6 background tasks`) and live subagent rows
// (`◯ general-purpose  …  1m 4s · ↓ 12.3k tokens`). Static `← N agent` is excluded: it counts finished
// agents too on Claude ≥2.1.284.
const CLAUDE_SPINNER = '[·✢✳✶✻✽*]'
const CLAUDE_TURN_DONE_RE = new RegExp(`^\\s*(?:${CLAUDE_SPINNER}\\s+.*\\bdone\\b|done\\b)`, 'i')
const CLAUDE_STILL_RUNNING_RE =
  /(?:^|·)\s*[1-9]\d*\s+(?:shells?|background\s+tasks?)\s+still\s+running\b/i
const CLAUDE_WAITING_AGENTS_RE = new RegExp(
  `^\\s*${CLAUDE_SPINNER}\\s+Waiting for [1-9]\\d*\\s+(?:background\\s+agents?|dynamic\\s+workflows?)\\s+to\\s+finish\\b`,
  'i'
)
const CLAUDE_BADGE_ITEM = '[1-9]\\d*\\s+(?:shells?|monitors?|local\\s+agents?|background\\s+tasks?)'
const CLAUDE_FOOTER_BADGE_RE = new RegExp(
  `(?:^|·)\\s*${CLAUDE_BADGE_ITEM}(?:\\s*,\\s*${CLAUDE_BADGE_ITEM})*(?=\\s*(?:·|,|$|…))`,
  'i'
)
const CLAUDE_AGENT_ROW_RE =
  /^\s*[◯○]\uFE0E?\s+\S.*(?:\s\d+(?:h|m|s)(?:\s*\d+[ms])?\b|\s·\s↓\s*[\d.]+[kKmM]?\s+tokens\b)/

// Kimi Code: status row below the composer shows `[N task(s) running]` / `[N agent(s) running]`,
// clipped with `…` at narrow widths (e.g. `[1 task ru…`, `[1 agen…`, `[1 t…`).
const KIMI_BADGE_STATES = ['task running', 'tasks running', 'agent running', 'agents running']
const KIMI_BADGE_TOKEN_RE = /\[[1-9]\d*\s+([^\]…]{1,16})(…|\])/g

// Codex CLI (`unified_exec`): 1 non-empty row above the idle `›` composer; hard-clipped without ellipsis.
const CODEX_BG_TERMINAL_RE = /^\s*[1-9]\d*\s+background\s+terminals?\s+running(?:\s*·.*|\s*)$/

// Gemini CLI (`ContextSummaryDisplay`): ` · N Background process(es)` on the StatusRow above the input box.
const GEMINI_BG_PROCESS_RE = /(?:^|\s·\s)[1-9]\d*\s+Background\s+process(?:es)?\s*$/

// Qwen Code: footer pill (` · 1 shell, 1 local agent`, excludes `N task(s) done` / paused) and
// LiveAgentPanel running rows (`○︎ … ▶ 5s`, nested `↳ `, selected `▸ `) below the composer.
const QWEN_FOOTER_PILL_RE =
  /(?:^|·)\s*[1-9]\d*\s+(?:shells?|local\s+agents?|monitors?|workflows?|dreams?)(?!\s+paused)(?:\b|(?=…))/i
const QWEN_LIVE_AGENT_ROW_RE = /^\s*(?:▸\s+)?(?:[├└│↳]\s*)*○\uFE0E?\s+\S.*\s▶\s*\d/

// OpenCode V2: `↓ N subagent(s) · M shell(s)` on the footer row below the `╹▀▀▀` composer edge.
const OPENCODE_FOOTER_RE =
  /(?:^|\s)↓\s+[1-9]\d*\s+(?:subagents?|shells?|scripts?|images?|videos?)\b/

// Antigravity CLI (`agy`): active-items tray rows and status-line `N subagent(s)` / `N task(s)` counts.
const AGY_TRAY_ROW_RE = /^\s*●\s+(?:Agent\(|Swarm\(|\[\d{2}:\d{2}:\d{2}\]\s+\S.*\brunning\b)/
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

const matchClaudeAbove = (above: string[]): string | null => {
  for (let i = above.length - 1; i >= 0; i -= 1) {
    const line = (above[i] ?? '').trimEnd()
    if (CLAUDE_PROSE_RE.test(line)) return null
    if (CLAUDE_WAITING_AGENTS_RE.test(line)) return line
    if (!CLAUDE_TURN_DONE_RE.test(line)) continue
    if (CLAUDE_STILL_RUNNING_RE.test(line)) return line
    // Narrow panes soft-wrap `✻ … done <time> ·` and `N shell still running` onto two rows.
    const wrapped = (above[i + 1] ?? '').trimEnd()
    if (/·$/.test(line) && wrapped && !CLAUDE_PROSE_RE.test(wrapped)) {
      return CLAUDE_STILL_RUNNING_RE.test(wrapped) ? wrapped : null
    }
    return null
  }
  return null
}

const matchClaude: BrandMatcher = ({ above, below }) =>
  matchClaudeAbove(above) ??
  firstMatch(below, (line) => CLAUDE_FOOTER_BADGE_RE.test(line) || CLAUDE_AGENT_ROW_RE.test(line))

const matchKimiLine = (line: string): boolean => {
  for (const match of line.matchAll(KIMI_BADGE_TOKEN_RE)) {
    const text = (match[1] ?? '').trim().toLowerCase()
    if (!text) continue
    if (match[2] === ']') {
      if (KIMI_BADGE_STATES.includes(text)) return true
      continue
    }
    if (KIMI_BADGE_STATES.some((full) => full.startsWith(text))) return true
  }
  return false
}

const geminiStatusRows = (above: string[]): string[] => {
  const rows: string[] = []
  for (let i = above.length - 1; i >= 0; i -= 1) {
    const line = above[i] ?? ''
    if (RULE_RE.test(line)) break
    rows.unshift(line)
  }
  return rows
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
  kimi: ({ below }) => firstMatch(below, matchKimiLine),
  codex: ({ above }) => firstMatch(above, (line) => CODEX_BG_TERMINAL_RE.test(line)),
  gemini: ({ above }) =>
    firstMatch(geminiStatusRows(above), (line) => GEMINI_BG_PROCESS_RE.test(line)),
  qwen: ({ below }) =>
    firstMatch(
      below,
      (line) => QWEN_FOOTER_PILL_RE.test(line) || QWEN_LIVE_AGENT_ROW_RE.test(line)
    ),
  opencode: ({ below }) => firstMatch(below.slice(0, 2), (line) => OPENCODE_FOOTER_RE.test(line)),
  agy: ({ below }) =>
    firstMatch(
      below,
      (line) =>
        AGY_TRAY_ROW_RE.test(line) || AGY_STATUS_COUNT_RE.test(line) || AGY_TIMER_RE.test(line)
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
  const nonEmpty = viewportText.split('\n').filter((line) => line.trim().length > 0)
  const composer = findComposerRegion(nonEmpty)
  if (!composer) return null
  const aboveRows = ABOVE_ROWS_BY_BRAND[brand] ?? 0
  const above =
    aboveRows > 0 ? nonEmpty.slice(Math.max(0, composer.top - aboveRows), composer.top) : []
  const below = nonEmpty.slice(composer.bottom + 1, composer.bottom + 1 + MAX_BELOW_ROWS)
  const line = matcher({ above, below })
  return line ? { brand, line: line.trim() } : null
}

export const hasBackgroundActivity = (
  viewportText: string,
  capabilities: Pick<PresetCapabilities, 'brand'> | null | undefined
): boolean => detectBackgroundActivity(viewportText, capabilities) !== null
