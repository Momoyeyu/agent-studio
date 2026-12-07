import type { PresetCapabilities } from '../shared/types.ts'
import { summarizeTerminalTail } from './ansi.ts'

const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const PASTE_ACK = /\[(?:Pasted text #\d+|Pasted Content [\d,]+ chars)/

const TRUST_OR_LOGIN =
  /Do you trust|trust this (?:folder|directory|workspace)|Log in|Sign in|Press Enter to confirm/i

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface WriterTarget {
  isAlive: () => boolean
  write: (data: string) => void
  getOutputLength: () => number
  getOutputSince: (offset: number) => string
  getTail: () => string
}

export const isPromptReady = (
  tailRaw: string,
  capabilities: PresetCapabilities | null
): boolean => {
  const tail = summarizeTerminalTail(tailRaw, { lines: 30, maxBytes: 8192 })
  if (TRUST_OR_LOGIN.test(tail)) return false
  if (capabilities?.prompt_ready?.test(tail)) return true
  return /(?:^|\n)\s*[❯›]\s*$/.test(tail)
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
      if (isPromptReady(this.target.getTail(), this.capabilities)) return
      const elapsed = Date.now() - startedAt
      if (elapsed >= timeoutMs) return
      if (elapsed >= softFallbackMs) {
        const tail = summarizeTerminalTail(this.target.getTail(), { lines: 20, maxBytes: 4096 })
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
