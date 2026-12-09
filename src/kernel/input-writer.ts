import type { PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars)/

const TRUST_OR_LOGIN =
  /Do you trust|trust this (?:folder|directory|workspace)|Log in|Sign in|Press Enter to confirm/i

// Unquoted TUI footer/status hints that real agent CLIs only display while actively executing.
const INTERRUPT_HINT_RE =
  /(?:^|[\s(·•|│┃,])(?:(?:press\s+)?(?:esc|escape|ctrl\s*\+\s*c)\s+(?:again\s+)?(?:to\s+)?(?:interrupt|cancel|stop|abort)|(?:esc|ctrl\s*\+\s*c)\s+interrupt)(?:$|[\s)·•|│┃,;])/i

// Leading Braille spinner frame (used by Ink/Ratatui/PromptToolkit TUIs while busy).
const BRAILLE_SPINNER_LINE_RE = /^\s*(?:[│┃]\s*)?[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\s|$)/

// Short active spinner/progress line ending in ellipsis (distinguishes "✶ Thinking… (12s)" from
// completed summary lines like "✻ Worked for 1m 6s" and regular prose bullets).
const ACTIVE_PROGRESS_LINE_RE =
  /^\s*(?:[│┃]\s*)?[·✢✳✶✻✽*●•◦○◐◓◑◒]\s+(?:[A-Z][A-Za-z0-9'-]*(?:\s+[A-Za-z0-9'./-]+){0,5})\s*(?:…|\.\.\.)(?:\s*\([^)]*\))?\s*(?:[│┃]\s*)?$/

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
  return rendered
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
}

export const isAgentBusyScreen = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): boolean => {
  const nonEmpty = normalizeScreenLines(screenOrRaw, {
    preRendered: options.preRendered,
    lines: 30,
    maxBytes: 8192,
  })
  const bottom = nonEmpty.slice(-12)
  for (const line of bottom) {
    if (INTERRUPT_HINT_RE.test(line)) return true
    if (BRAILLE_SPINNER_LINE_RE.test(line)) return true
    if (ACTIVE_PROGRESS_LINE_RE.test(line)) return true
  }
  return false
}

export const isPromptReady = (
  tailRaw: string,
  capabilities: PresetCapabilities | null | undefined,
  options: { preRendered?: boolean } = {}
): boolean => {
  const nonEmpty = normalizeScreenLines(tailRaw, {
    preRendered: options.preRendered,
    lines: 30,
    maxBytes: 8192,
  })
  if (nonEmpty.length === 0) return false
  const fullTail = nonEmpty.join('\n')
  if (TRUST_OR_LOGIN.test(fullTail)) return false
  const bottom = nonEmpty.slice(-12)
  for (const line of bottom) {
    if (INTERRUPT_HINT_RE.test(line)) return false
    if (BRAILLE_SPINNER_LINE_RE.test(line)) return false
    if (ACTIVE_PROGRESS_LINE_RE.test(line)) return false
  }
  const promptRegion = nonEmpty.slice(-15).join('\n')
  if (capabilities?.prompt_ready) {
    return capabilities.prompt_ready.test(promptRegion)
  }
  const lastThree = nonEmpty.slice(-3).join('\n')
  if (GENERIC_CLI_PROMPT_RE.test(lastThree)) return true
  const lastLine = nonEmpty[nonEmpty.length - 1] ?? ''
  if (POSIX_SHELL_PROMPT_RE.test(lastLine)) return true
  if (ZSH_PERCENT_PROMPT_RE.test(lastLine) && !/\d%\s*$/.test(lastLine)) return true
  return false
}

export class NodeInputWriter {
  private chain: Promise<unknown> = Promise.resolve()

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

  async waitForPrompt(timeoutMs = 10000): Promise<void> {
    const startedAt = Date.now()
    const softFallbackMs = 3500
    while (this.target.isAlive()) {
      const screen = this.target.getScreen?.()
      const ready = screen
        ? isPromptReady(screen, this.capabilities, { preRendered: true })
        : isPromptReady(this.target.getTail(), this.capabilities)
      if (ready) return
      const elapsed = Date.now() - startedAt
      if (elapsed >= timeoutMs) return
      if (elapsed >= softFallbackMs) {
        const tail = screen
          ? normalizeScreenLines(screen, { preRendered: true }).slice(-20).join('\n')
          : summarizeTerminalTail(this.target.getTail(), { lines: 20, maxBytes: 4096 })
        if (!TRUST_OR_LOGIN.test(tail) && tail.length > 0) return
      }
      await sleep(100)
    }
    throw new Error('Agent process exited before becoming ready')
  }

  async submitPrompt(text: string): Promise<void> {
    return this.enqueue(() => this.submitPromptNow(text))
  }

  async submitPromptNow(text: string): Promise<void> {
    if (!this.target.isAlive()) throw new Error('Agent process is not running')
    const clean = text.replaceAll(PASTE_START, '').replaceAll(PASTE_END, '')
    const bracketed = this.capabilities?.paste_style === 'bracketed'
    const baseline = this.target.getOutputLength()

    if (!bracketed) {
      this.target.write(clean.replaceAll('\r', ''))
      await sleep(120)
      if (this.target.isAlive()) this.target.write('\r')
      return
    }

    this.target.write(`${PASTE_START}${clean}${PASTE_END}`)
    const minDelay = Math.min(1200, Math.max(180, Math.ceil(clean.length / 5)))
    const ackDeadline = Date.now() + 2200
    const startedAt = Date.now()
    let acknowledgedAt: number | null = null

    while (this.target.isAlive()) {
      const delta = this.target.getOutputSince(baseline)
      if (acknowledgedAt === null && PASTE_ACK.test(summarizeTerminalTail(delta, { lines: 20 }))) {
        acknowledgedAt = Date.now()
      }
      const elapsed = Date.now() - startedAt
      if (acknowledgedAt !== null && Date.now() - acknowledgedAt >= 80 && elapsed >= minDelay) {
        break
      }
      if (elapsed >= minDelay && (clean.length < 1800 || Date.now() >= ackDeadline)) {
        break
      }
      await sleep(40)
    }

    if (!this.target.isAlive()) throw new Error('Agent process exited while submitting input')
    this.target.write('\r')
  }

  async interrupt(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.target.isAlive()) return
      this.target.write('\u001b')
      await sleep(250)
    })
  }
}
