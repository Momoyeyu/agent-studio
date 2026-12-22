import { summarizeTerminalTail } from './ansi.ts'
import { normalizeScreenLines } from './interaction-prompt.ts'

export const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars|\d+ lines pasted)/i
const COMPOSER_PREFIX_RE = /^\s*[│┃]?\s*[>❯›]\s+/
// Bottom input line, including an empty `›` composer (trailing space trimmed by normalization).
const COMPOSER_LINE_RE = /^\s*[│┃]?\s*[>❯›](?:\s|$)/
const PASTE_SIZE_RE =
  /^\[(?:Pasted text #\d+ \+(\d+) lines|Pasted Content ([\d,]+) chars|(\d+) lines pasted)\]$/i

const firstLineOf = (clean: string): string =>
  (clean.split('\n').find((l) => l.trim().length > 0) ?? '').trim().slice(0, 24)

// Legacy verifySubmit heuristic: any paste marker or the first line near the bottom.
export const hasUnsubmittedPasteInInputBox = (screen: string, clean: string): boolean => {
  const bottom = normalizeScreenLines(screen, { preRendered: true }).slice(-8)
  if (PASTE_ACK.test(bottom.join('\n'))) return true
  const snippet = firstLineOf(clean)
  return (
    snippet.length >= 8 &&
    bottom.some((line) => COMPOSER_PREFIX_RE.test(line) && line.includes(snippet))
  )
}

const markerMatchesPaste = (line: string, clean: string): boolean => {
  const m = PASTE_SIZE_RE.exec(line)
  if (!m) return false
  const newlines = clean.split('\n').length - 1
  const lines = m[1] ?? m[3]
  if (lines !== undefined) return Math.abs(Number(lines) - newlines) <= 1
  const chars = Number((m[2] ?? '').replaceAll(',', ''))
  return Math.abs(chars - clean.length) <= Math.max(2, clean.length * 0.01)
}

// Proof that the composer *currently* holds this paste: the bottom-most composer line (never a
// transcript echo above it) shows this paste's first line or a size-matched paste marker.
export const composerHoldsPaste = (screen: string, clean: string): boolean => {
  const bottom = normalizeScreenLines(screen, { preRendered: true }).slice(-8)
  const composer = bottom.findLast((line) => COMPOSER_LINE_RE.test(line))
  if (!composer) return false
  const snippet = firstLineOf(clean)
  const visibleText = composer
    .replace(COMPOSER_PREFIX_RE, '')
    .replace(/\s*[│┃]\s*$/, '')
    .trim()
  return (
    markerMatchesPaste(visibleText, clean) ||
    (snippet.length >= 8 && visibleText.startsWith(snippet))
  )
}

export interface OwnedSubmitHost {
  isAlive: () => boolean
  screen: () => Promise<{ blocker: string | null; busy: boolean; viewport: string }>
  hasHumanInput: () => boolean
  hasScreenDraft: () => boolean
  pressEnter: () => boolean
}

export const UNCONFIRMED_SUBMIT = '报告仍在输入框，未确认提交'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Runs inside the paste→Enter section, so human keys stay buffered and can't merge into the
// report. Enter is retried once only while the composer provably still holds this paste; if it
// is still there afterwards (or a human draft makes a retry unsafe) the paste stays pending.
export const confirmOwnedSubmit = async (
  host: OwnedSubmitHost,
  clean: string
): Promise<{ blockedBy: string | null; submitted: boolean }> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await sleep(600)
    if (!host.isAlive()) return { blockedBy: null, submitted: true }
    const { blocker, busy, viewport } = await host.screen()
    if (blocker) return { blockedBy: blocker, submitted: true }
    if (busy || !host.hasScreenDraft() || !composerHoldsPaste(viewport, clean)) {
      return { blockedBy: null, submitted: true }
    }
    if (attempt === 1 || host.hasHumanInput() || !host.pressEnter()) {
      return { blockedBy: UNCONFIRMED_SUBMIT, submitted: false }
    }
  }
  return { blockedBy: UNCONFIRMED_SUBMIT, submitted: false }
}

interface PasteOutput {
  isAlive: () => boolean
  getOutputLength: () => number
  getOutputSince: (offset: number) => string
}

export const waitForPasteAck = async (
  target: Pick<PasteOutput, 'isAlive' | 'getOutputLength' | 'getOutputSince'>,
  clean: string,
  baseline: number,
  readScreen?: () => Promise<{ blocker: string | null }>
): Promise<{ blockedBy: string | null }> => {
  const minDelay = Math.min(1200, Math.max(220, Math.ceil(clean.length / 5)))
  const startedAt = Date.now()
  const ackDeadline = startedAt + 2400
  let acknowledgedAt: number | null = null
  let lastOutputLen = baseline
  let lastChangeAt = startedAt

  while (target.isAlive()) {
    if (readScreen) {
      const { blocker: blockedBy } = await readScreen()
      if (blockedBy) return { blockedBy }
    }
    const currentLen = target.getOutputLength()
    if (currentLen !== lastOutputLen) {
      lastOutputLen = currentLen
      lastChangeAt = Date.now()
    }
    const delta = target.getOutputSince(baseline)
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

// An automatic, short-lived TUI overlay may cover an agent-owned paste. Wait within
// the protected submission section, but never press a key while the overlay is visible.
export const waitForTransientPasteScreen = async <S extends { blocker: string | null }>(
  readScreen: () => Promise<S>,
  isAlive: () => boolean,
  hasHumanInput: () => boolean
): Promise<S> => {
  let state = await readScreen()
  const deadline = Date.now() + 600
  while (state.blocker && isAlive() && !hasHumanInput() && Date.now() < deadline) {
    await sleep(40)
    state = await readScreen()
  }
  return state
}
