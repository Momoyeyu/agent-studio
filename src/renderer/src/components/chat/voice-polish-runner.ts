import type { VoicePolishInput, VoicePolishResult } from '../../../../shared/voice-polish.ts'

export interface VoicePolishRunnerDeps {
  /** Resolves effective `polish_active`. Rejection is treated as `false` (no polish call). */
  isPolishActive: () => Promise<boolean>
  polish: (input: VoicePolishInput, signal?: AbortSignal) => Promise<VoicePolishResult>
  /** Best-effort kernel-side abort; rejections are swallowed. */
  cancelPolish: (requestId: string) => Promise<unknown>
  createRequestId?: () => string
}

export interface VoicePolishOutcome {
  /** The exact string to commit. */
  text: string
  /** The raw ASR transcript, kept only in memory so the composer can offer a revert. */
  raw: string
  /** True only when the provider actually polished the transcript. */
  polished: boolean
}

export interface VoicePolishHandle {
  /** Always resolves (never rejects) with the text to commit and whether polish produced it. */
  promise: Promise<VoicePolishOutcome>
  /** Aborts in-flight polish and resolves with the raw text (`polished: false`). Idempotent. */
  skip: () => void
}

const noop = () => {}

let requestSeq = 0

const nextRequestId = (): string => {
  requestSeq += 1
  return `vp-${Date.now().toString(36)}-${requestSeq}`
}

const rawOutcome = (raw: string): VoicePolishOutcome => ({ text: raw, raw, polished: false })

const passthrough = (text: string): VoicePolishHandle => ({
  promise: Promise.resolve(rawOutcome(text)),
  skip: noop,
})

const polishedOrRaw = (result: VoicePolishResult | null, raw: string): VoicePolishOutcome => {
  const text = result?.text
  if (!result?.polished || typeof text !== 'string' || !text.trim()) return rawOutcome(raw)
  return { text, raw, polished: true }
}

/**
 * Runs one optional post-stop polish request. Never rejects and never throws: when polish is
 * inactive, skipped, or fails in any way, `promise` resolves with `raw` and `polished: false` so
 * the user's words are always committed without a toast.
 */
export const runVoicePolish = (text: string, deps: VoicePolishRunnerDeps): VoicePolishHandle => {
  if (!text.trim()) return passthrough(text)

  const abort = new AbortController()
  let requestId: string | null = null
  let skipped = false
  let settled = false
  let resolveSkip: (raw: VoicePolishOutcome) => void = noop
  // Raced against `polish` so `skip()` settles immediately even if `polish` ignores its signal.
  const skipSignal = new Promise<VoicePolishOutcome>((resolve) => {
    resolveSkip = resolve
  })

  const request = async (): Promise<VoicePolishOutcome> => {
    // Also raced against `skipSignal` so Escape settles even if the settings read stalls.
    const active = await Promise.race([
      deps.isPolishActive().catch(() => false),
      skipSignal.then(() => false),
    ])
    if (!active || skipped) return rawOutcome(text)
    const id = (deps.createRequestId ?? nextRequestId)()
    requestId = id
    const polished = deps
      .polish({ request_id: id, text }, abort.signal)
      .then((result) => polishedOrRaw(result, text))
      .catch(() => rawOutcome(text))
    return Promise.race([polished, skipSignal])
  }

  const promise = request().then(
    (outcome) => {
      settled = true
      return outcome
    },
    () => {
      settled = true
      return rawOutcome(text)
    }
  )

  return {
    promise,
    skip: () => {
      if (skipped || settled) return
      skipped = true
      abort.abort()
      resolveSkip(rawOutcome(text))
      if (requestId === null) return
      try {
        void deps.cancelPolish(requestId).catch(() => undefined)
      } catch {
        // Best-effort abort: a synchronous bridge throw must not abort `dispose()` mid-cleanup.
      }
    },
  }
}
