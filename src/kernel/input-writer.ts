import type { PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars|\d+ lines pasted)/i

const TRUST_BLOCKER_RE =
  /Do you trust|trust this (?:folder|directory|workspace|project)|one you trust|Quick safety check|Trust and continue|Yes,\s*I trust/i
const LOGIN_BLOCKER_RE = /\b(?:Log in|Sign in|Authenticate|Enter your API key|device code)\b/i
const MIGRATION_BLOCKER_RE = /Model migration available|is retiring/i
const PICKER_BLOCKER_RE =
  /(?:↑↓|↑\/↓)\s*navigate.*(?:Enter|enter)\s*(?:select|confirm)|(?:Press\s+)?Enter to confirm/i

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
  isBracketedPasteEnabled?: () => boolean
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
  return rendered
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
}

export const detectInteractiveBlocker = (
  screenOrRaw: string,
  options: { preRendered?: boolean } = {}
): string | null => {
  const nonEmpty = normalizeScreenLines(screenOrRaw, {
    preRendered: options.preRendered,
    lines: 30,
    maxBytes: 8192,
  })
  if (nonEmpty.length === 0) return null
  const text = nonEmpty.slice(-24).join('\n')
  if (TRUST_BLOCKER_RE.test(text)) return '信任目录确认'
  if (MIGRATION_BLOCKER_RE.test(text)) return '模型迁移提示'
  if (LOGIN_BLOCKER_RE.test(text)) return '登录认证提示'
  if (PICKER_BLOCKER_RE.test(text)) return '交互确认弹窗'
  return null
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
  if (detectInteractiveBlocker(fullTail, { preRendered: true })) return false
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

    if (!bracketed) {
      // Collapse newlines when bracketed paste is unavailable so multiline prompts are never
      // fragmented into multiple premature Enter submissions.
      const singleLine = clean.replace(/\r?\n+/g, '  ')
      this.target.write(singleLine)
      await sleep(150)
      if (this.target.isAlive()) this.target.write('\r')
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
      if (acknowledgedAt === null && PASTE_ACK.test(summarizeTerminalTail(delta, { lines: 20 }))) {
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
        (outputSettled || (clean.length < 1800 && elapsed >= minDelay + 120) || now >= ackDeadline)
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
    const beforeEnterLen = this.target.getOutputLength()
    this.target.write('\r')

    if (options.verifySubmit) {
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
        this.target.write('\r')
        await sleep(500)
      }
    }
    return { blockedBy: null }
  }

  async interrupt(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.target.isAlive()) return
      this.target.write('\u001b')
      await sleep(250)
    })
  }
}
