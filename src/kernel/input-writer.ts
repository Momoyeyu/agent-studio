import { isTerminalProtocolReply } from '../shared/terminal.ts'
import type { PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'
import {
  detectInteractiveBlocker,
  isAgentBusyScreen,
  isPromptReady,
  normalizeScreenLines,
} from './interaction-prompt.ts'

export {
  analyzeRenderedScreen,
  detectInteractiveBlocker,
  detectInteractivePrompt,
  type InteractivePromptMatch,
  isAgentBusyScreen,
  isPromptReady,
} from './interaction-prompt.ts'
export {
  encodeTerminalKey,
  encodeTerminalKeySteps,
  splitTerminalKeyChord,
} from './terminal-keys.ts'

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars|\d+ lines pasted)/i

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

  get inputSequence(): number {
    return this.userInputSeq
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

  async restoreDraft(text: string, canWrite: () => boolean): Promise<boolean> {
    return this.enqueue(async () => {
      const clean = text.replaceAll(PASTE_START, '').replaceAll(PASTE_END, '')
      if (!clean || !this.target.isAlive() || !canWrite()) return false
      const bracketed =
        this.capabilities?.paste_style === 'bracketed' ||
        this.target.isBracketedPasteEnabled?.() === true
      const baseline = this.target.getOutputLength()
      this.submitDepth += 1
      try {
        if (!this.target.isAlive() || !canWrite()) return false
        if (bracketed) {
          this.target.write(`${PASTE_START}${clean}${PASTE_END}`)
          await this.waitForPasteAck(clean, baseline, false)
        } else {
          this.target.write(clean.replace(/\r?\n+/g, '  '))
          await sleep(100)
        }
        return this.target.isAlive()
      } finally {
        this.releaseSubmitSection()
      }
    })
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
