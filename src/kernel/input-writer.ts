import {
  DEFAULT_STOP_KEY_DELAY_MS,
  DEFAULT_STOP_TIMEOUT_MS,
  type InterruptCapability,
  type InterruptOutcome,
  resolveInterruptCapability,
} from '../shared/interrupt.ts'
import { isKittyKeyReleaseSeq, isTerminalProtocolReply } from '../shared/terminal.ts'
import type { PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'
import { analyzeInputScreen, normalizeScreenLines } from './interaction-prompt.ts'

export type { InteractivePromptMatch } from './interaction-labels.ts'
export {
  analyzeRenderedScreen,
  detectInteractivePrompt,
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
const IDLE_FAST_TURN_GRACE_MS = 200
const SCREEN_PENDING = '终端画面正在刷新'
const LOCAL_MENU = '终端设置菜单'
const hasTurnToInterrupt = ({ busy, claudeWaiting }: { busy: boolean; claudeWaiting: boolean }) =>
  busy || claudeWaiting

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class PromptWaitPreemptedError extends Error {
  constructor() {
    super('Prompt wait preempted by urgent interrupt')
    this.name = 'PromptWaitPreemptedError'
  }
}

export interface WriterTarget {
  isAlive: () => boolean
  write: (data: string) => void
  getOutputLength: () => number
  getOutputSince: (offset: number) => string
  getTail: () => string
  getScreen?: () => string
  syncScreen?: () => Promise<void>
  hasPendingScreen?: () => boolean
  hasHumanInput?: () => boolean
  hasScreenDraft?: () => boolean
  isBracketedPasteEnabled?: () => boolean
  onPromptSubmitted?: (text: string, meta?: { autoRecovery?: boolean }) => void
  onPartialPaste?: () => void
}

export interface WaitForPromptOptions {
  timeoutMs?: number
  strictReady?: boolean
  settleMs?: number
  // Only queued prompt submissions opt in; recovery/wake readiness waits are never preempted.
  preemptible?: boolean
  queuedEpoch?: number
  onBlockerChange?: (reason: string | null) => void
}

export interface SubmitPromptNowOptions {
  verifySubmit?: boolean
  autoRecovery?: boolean
  resolveSubmitKey?: (
    screen: ReturnType<NodeInputWriter['screenState']>
  ) => string | Promise<string>
  // Check for interactive dialogs before paste and before the submit key without the verify sleep.
  guardBlocker?: boolean
  beforePaste?: (screen: ReturnType<NodeInputWriter['screenState']>) => string | null
  beforeSubmit?: (screen: ReturnType<NodeInputWriter['screenState']>) => string | null
}

export interface SubmitPromptNowResult {
  blockedBy: string | null
  // True once prompt bytes were written to the PTY, so callers must not blindly re-paste.
  pasted?: boolean
  submitted?: boolean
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
  private userTypedInLastSubmit = false
  private waitEpoch = 0
  private queuedWork = 0
  private readonly pendingUserInput: PendingUserInput[] = []
  private drainWaiters: Array<() => void> = []

  constructor(
    private readonly target: WriterTarget,
    private readonly capabilities: PresetCapabilities | null
  ) {}

  enqueue<T>(task: (queuedEpoch: number) => Promise<T>): Promise<T> {
    const epoch = this.waitEpoch
    this.queuedWork += 1
    const run = () => task(epoch)
    const next = this.chain.then(run, run).finally(() => {
      this.queuedWork -= 1
    })
    this.chain = next.catch(() => undefined)
    return next
  }

  get hasQueuedWork(): boolean {
    return this.queuedWork > 0
  }

  // Lets an urgent interrupt jump ahead of a queued ordinary send that is polling waitForPrompt().
  preemptWaits(): void {
    this.waitEpoch += 1
  }

  assertWaitCurrent(epoch: number): void {
    if (epoch !== this.waitEpoch) throw new PromptWaitPreemptedError()
  }

  get inputSequence(): number {
    return this.userInputSeq
  }

  // True when human keystrokes arrived during the last submitPromptNow() (buffered across
  // paste -> Enter or typed during verifySubmit), so markSubmitted() must keep their draft state.
  consumeUserTypedInLastSubmit(): boolean {
    const typed = this.userTypedInLastSubmit
    this.userTypedInLastSubmit = false
    return typed
  }

  writeKey(data: string): boolean {
    if (!this.target.isAlive()) return false
    this.target.write(data)
    return true
  }

  writeUserInput(data: string, onWritten?: () => void) {
    if (!data) return
    if (isTerminalProtocolReply(data)) {
      this.writeUserInputNow(data, onWritten)
      return
    }
    if (!isKittyKeyReleaseSeq(data)) this.userInputSeq += 1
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

  private async verifySettled(
    settleMs: number,
    throwIfPreempted: () => void,
    reportBlocker: (next: string | null) => void
  ): Promise<boolean> {
    const settleEnd = Date.now() + settleMs
    while (Date.now() < settleEnd) {
      await sleep(Math.min(100, Math.max(20, settleEnd - Date.now())))
      throwIfPreempted()
      if (!this.target.isAlive()) {
        throw new Error('Agent process exited before becoming ready')
      }
      const verify = await this.settledScreenState()
      if (verify.blocker) reportBlocker(verify.blocker)
      if (verify.blocker || !verify.ready) return false
    }
    throwIfPreempted()
    return true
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
    const preemptible = opts.preemptible === true
    const epoch = opts.queuedEpoch ?? this.waitEpoch
    let lastBlocker: string | null = null

    const reportBlocker = (next: string | null) => {
      if (next !== lastBlocker) {
        lastBlocker = next
        opts.onBlockerChange?.(next)
      }
    }
    const throwIfPreempted = () => {
      if (preemptible) this.assertWaitCurrent(epoch)
    }

    while (this.target.isAlive()) {
      throwIfPreempted()
      const { blocker, ready, busy, hasContent } = await this.settledScreenState()
      throwIfPreempted()
      if (!this.target.isAlive()) break
      reportBlocker(blocker)

      if (!blocker && ready) {
        if (
          settleMs > 0 &&
          !(await this.verifySettled(settleMs, throwIfPreempted, reportBlocker))
        ) {
          await sleep(100)
          continue
        }
        throwIfPreempted()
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
        if (!busy && hasContent) {
          throwIfPreempted()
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

  currentBlocker(): string | null {
    return this.screenState().blocker
  }

  screenState() {
    const { text, preRendered } = this.readRendered()
    const state = analyzeInputScreen(text, this.capabilities, preRendered)
    const blocker = state.prompt?.label ?? (state.localMenu ? LOCAL_MENU : null)
    return {
      ...state,
      viewport: preRendered ? text : '',
      blocker: this.target.hasPendingScreen?.() ? SCREEN_PENDING : blocker,
      contentBlocker: blocker,
    }
  }

  async settledScreenState(): Promise<ReturnType<NodeInputWriter['screenState']>> {
    await this.target.syncScreen?.()
    return this.screenState()
  }

  // A screen that is still refreshing is not a blocker: the paste echo, spinners and TUI redraws
  // keep output flowing, and reading the screen itself flushes fresh chunks. Re-sync a few times,
  // then judge the latest rendered content so continuous output can't strand a paste unsubmitted
  // (or defer a report forever). Real prompts/menus still block.
  private async guardedScreenState(): Promise<ReturnType<NodeInputWriter['screenState']>> {
    let state = await this.settledScreenState()
    for (let i = 0; i < 4 && state.blocker === SCREEN_PENDING; i += 1) {
      await sleep(20)
      state = await this.settledScreenState()
    }
    return state.blocker === SCREEN_PENDING ? { ...state, blocker: state.contentBlocker } : state
  }

  hasVisibleDraft(screen = this.screenState()): boolean {
    return (
      !screen.blocker &&
      (screen.autocomplete || (screen.promptRegion && this.target.hasScreenDraft?.() === true))
    )
  }

  async sendInterruptKeys(
    capability: InterruptCapability,
    canWrite?: (screen: ReturnType<NodeInputWriter['screenState']>) => boolean
  ): Promise<boolean> {
    const delayMs = capability.stop_key_delay_ms ?? DEFAULT_STOP_KEY_DELAY_MS
    for (const key of capability.stop_keys) {
      await this.target.syncScreen?.()
      const screen = this.screenState()
      if (screen.blocker || canWrite?.(screen) === false || !this.writeKey(key)) return false
      await sleep(delayMs)
    }
    return true
  }

  private async waitForPasteAck(
    clean: string,
    baseline: number,
    guardBlocker: boolean
  ): Promise<{ blockedBy: string | null }> {
    const minDelay = Math.min(1200, Math.max(220, Math.ceil(clean.length / 5)))
    const startedAt = Date.now()
    const ackDeadline = startedAt + 2400
    let acknowledgedAt: number | null = null
    let lastOutputLen = baseline
    let lastChangeAt = startedAt

    while (this.target.isAlive()) {
      if (guardBlocker) {
        const { blocker: blockedBy } = await this.guardedScreenState()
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
  ): Promise<SubmitPromptNowResult> {
    const seqAtEnter = this.userInputSeq
    const firstLine = (clean.split('\n').find((l) => l.trim().length > 0) ?? '').trim().slice(0, 24)
    await sleep(600)
    if (!this.target.isAlive()) return { blockedBy: null, pasted: true }
    const { blocker, busy, viewport } = await this.guardedScreenState()
    if (blocker) return { blockedBy: blocker, pasted: true, submitted: true }
    const unchanged = this.target.getOutputLength() === beforeEnterLen
    if (!busy && (unchanged || (viewport && hasUnsubmittedPasteInInputBox(viewport, firstLine)))) {
      if (this.userInputSeq === seqAtEnter && !this.target.hasHumanInput?.()) this.writeKey('\r')
      await sleep(500)
    }
    return { blockedBy: null, pasted: true }
  }

  private optionalScreen(hook: unknown) {
    return hook ? this.screenState() : null
  }

  async submitPromptNow(
    text: string,
    options: SubmitPromptNowOptions = {}
  ): Promise<SubmitPromptNowResult> {
    const seqAtStart = this.userInputSeq
    this.userTypedInLastSubmit = false
    try {
      return await this.writePromptNow(text, options)
    } finally {
      this.userTypedInLastSubmit = this.userInputSeq !== seqAtStart
    }
  }

  private async writePromptNow(
    text: string,
    options: SubmitPromptNowOptions
  ): Promise<SubmitPromptNowResult> {
    const guardBlocker =
      options.verifySubmit === true ||
      options.guardBlocker === true ||
      options.resolveSubmitKey !== undefined
    if (!this.target.isAlive()) throw new Error('Agent process is not running')
    const screen = guardBlocker
      ? await this.guardedScreenState()
      : this.optionalScreen(options.beforePaste)
    const preBlocker = screen?.blocker ?? (screen ? options.beforePaste?.(screen) : null)
    if (preBlocker) return { blockedBy: preBlocker, pasted: false }

    const clean = text.replaceAll(PASTE_START, '').replaceAll(PASTE_END, '')
    const bracketed =
      this.capabilities?.paste_style === 'bracketed' ||
      this.target.isBracketedPasteEnabled?.() === true
    const payload = bracketed ? clean : clean.replace(/(?:\r\n?|\n)+/g, '  ')
    const baseline = this.target.getOutputLength()

    // Buffer human keys until the paste either submits or stops at a blocker.
    this.submitDepth += 1
    let beforeEnterLen: number
    let pasted = false
    let submitted = false
    try {
      if (!this.writeKey(bracketed ? `${PASTE_START}${payload}${PASTE_END}` : payload)) {
        throw new Error('Agent process is not running')
      }
      pasted = true
      if (bracketed) {
        const ack = await this.waitForPasteAck(clean, baseline, guardBlocker)
        if (ack.blockedBy) return { blockedBy: ack.blockedBy, pasted: true }
      } else {
        await sleep(150)
      }
      let submitKey = '\r'
      if (options.resolveSubmitKey) {
        const screen = await this.guardedScreenState()
        if (screen.blocker) return { blockedBy: screen.blocker, pasted: true }
        if (!this.target.isAlive()) return { blockedBy: '终端已停止', pasted: true }
        submitKey = await options.resolveSubmitKey(screen)
      }
      const submitScreen = guardBlocker
        ? await this.guardedScreenState()
        : this.optionalScreen(options.beforeSubmit)
      const blocker =
        submitScreen?.blocker ?? (submitScreen ? options.beforeSubmit?.(submitScreen) : null)
      if (blocker || !submitKey) return { blockedBy: blocker ?? '交互确认弹窗', pasted: true }
      beforeEnterLen = this.target.getOutputLength()
      if (!this.writeKey(submitKey)) return { blockedBy: '终端已停止', pasted: true }
      submitted = true
      this.target.onPromptSubmitted?.(payload, { autoRecovery: options.autoRecovery })
    } finally {
      if (pasted && !submitted) this.target.onPartialPaste?.()
      this.releaseSubmitSection()
    }

    return bracketed && options.verifySubmit
      ? this.verifySubmittedPaste(clean, beforeEnterLen)
      : { blockedBy: null, pasted: true }
  }

  async restoreDraft(
    text: string,
    canWrite: () => boolean,
    onWritten: (text: string) => void
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const clean = text.replaceAll(PASTE_START, '').replaceAll(PASTE_END, '')
      await this.target.syncScreen?.()
      if (!clean || !this.target.isAlive() || !canWrite() || this.currentBlocker()) return false
      const bracketed =
        this.capabilities?.paste_style === 'bracketed' ||
        this.target.isBracketedPasteEnabled?.() === true
      const baseline = this.target.getOutputLength()
      this.submitDepth += 1
      try {
        if (!this.target.isAlive() || !canWrite()) return false
        if (bracketed) {
          this.target.write(`${PASTE_START}${clean}${PASTE_END}`)
          onWritten(clean)
          await this.waitForPasteAck(clean, baseline, false)
        } else {
          const singleLine = clean.replace(/\r?\n+/g, '  ')
          this.target.write(singleLine)
          onWritten(clean)
          await sleep(100)
        }
        return this.target.isAlive()
      } finally {
        this.releaseSubmitSection()
      }
    })
  }

  private async waitUntilNotBusy(timeoutMs: number): Promise<'settled' | 'blocked' | 'busy'> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (this.target.isAlive()) {
      const screen = await this.settledScreenState()
      if (screen.blocker) return 'blocked'
      if (!hasTurnToInterrupt(screen)) return 'settled'
      if (Date.now() >= deadline) return 'busy'
      await sleep(80)
    }
    return 'settled'
  }

  async interrupt(
    options: { assumeBusy?: () => boolean; hasRunningTurn?: () => boolean } = {}
  ): Promise<InterruptOutcome> {
    return this.enqueue(async () => {
      await this.waitForSubmitDrain()
      this.flushPendingUserInput()
      if (!this.target.isAlive()) return 'not_running'
      let state = await this.settledScreenState()
      if (!this.target.isAlive()) return 'not_running'
      // Never inject Esc into trust/permission/question dialogs (it can deny or exit the CLI).
      if (state.blocker) return 'blocked'
      if (!hasTurnToInterrupt(state) && options.assumeBusy?.()) {
        // A fast turn may have finished before its busy frame painted; wait briefly for busy
        // evidence so an already-idle prompt never receives Esc (or OpenCode's double Esc).
        const deadline = Date.now() + IDLE_FAST_TURN_GRACE_MS
        while (this.target.isAlive() && !hasTurnToInterrupt(state) && Date.now() < deadline) {
          await sleep(40)
          state = await this.settledScreenState()
          if (state.blocker) return 'blocked'
        }
      }
      // An open `/` or `@` autocomplete suppresses `ready` while the CLI sits idle at its composer;
      // sending Esc there would only dismiss the popup and misreport `interrupted`. A running turn
      // may just be in a busy-detection gap (spinner redraw or scrolled off), so still Esc it.
      const idleAtComposer =
        state.ready || (options.hasRunningTurn?.() !== true && state.promptRegion)
      if (!hasTurnToInterrupt(state) && idleAtComposer) return 'already_idle'
      const capability = resolveInterruptCapability(this.capabilities)
      const timeoutMs = capability.stop_timeout_ms ?? DEFAULT_STOP_TIMEOUT_MS
      if (!(await this.sendInterruptKeys(capability)))
        return this.target.isAlive() ? 'blocked' : 'not_running'
      let settled = await this.waitUntilNotBusy(timeoutMs)
      if (settled === 'busy' && capability.stop_keys.length === 1) {
        const now = await this.settledScreenState()
        if (now.blocker) return 'blocked'
        if (hasTurnToInterrupt(now)) {
          if (!(await this.sendInterruptKeys(capability)))
            return this.target.isAlive() ? 'blocked' : 'not_running'
          settled = await this.waitUntilNotBusy(Math.min(2000, Math.max(500, timeoutMs / 2)))
        } else {
          settled = 'settled'
        }
      }
      if (!this.target.isAlive()) return 'not_running'
      if (settled === 'blocked') return 'blocked'
      return settled === 'settled' ? 'interrupted' : 'still_busy'
    })
  }
}
