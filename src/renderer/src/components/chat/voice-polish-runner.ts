import type { VoicePolishInput, VoicePolishResult } from '../../../../shared/voice-polish.ts'

export interface VoicePolishRunnerDeps {
  /** Resolves effective `polish_active`. Rejection is treated as `false` (no polish call). */
  isPolishActive: () => Promise<boolean>
  polish: (input: VoicePolishInput, signal?: AbortSignal) => Promise<VoicePolishResult>
  /** Best-effort kernel-side abort; rejections are swallowed. */
  cancelPolish: (requestId: string) => Promise<unknown>
  createRequestId?: () => string
}

export interface VoicePolishHandle {
  /** Always resolves (never rejects) with the exact string to commit. */
  promise: Promise<string>
  /** Aborts in-flight polish and resolves with the raw text. Idempotent. */
  skip: () => void
}

const noop = () => {}

let requestSeq = 0

const nextRequestId = (): string => {
  requestSeq += 1
  return `vp-${Date.now().toString(36)}-${requestSeq}`
}

const passthrough = (text: string): VoicePolishHandle => ({
  promise: Promise.resolve(text),
  skip: noop,
})

const polishedOrRaw = (result: VoicePolishResult | null, raw: string): string => {
  const text = result?.text
  return typeof text === 'string' && text.trim() ? text : raw
}

/**
 * Runs one optional post-stop polish request. Never rejects and never throws: when polish is
 * inactive, skipped, or fails in any way, `promise` resolves with `raw` so the user's words are
 * always committed without a toast.
 */
export const runVoicePolish = (text: string, deps: VoicePolishRunnerDeps): VoicePolishHandle => {
  if (!text.trim()) return passthrough(text)

  const abort = new AbortController()
  let requestId: string | null = null
  let skipped = false
  let settled = false
  let resolveSkip: (raw: string) => void = noop
  // Raced against `polish` so `skip()` settles immediately even if `polish` ignores its signal.
  const skipSignal = new Promise<string>((resolve) => {
    resolveSkip = resolve
  })

  const request = async (): Promise<string> => {
    // Also raced against `skipSignal` so Escape settles even if the settings read stalls.
    const active = await Promise.race([
      deps.isPolishActive().catch(() => false),
      skipSignal.then(() => false),
    ])
    if (!active || skipped) return text
    const id = (deps.createRequestId ?? nextRequestId)()
    requestId = id
    const polished = deps.polish({ request_id: id, text }, abort.signal).catch(() => null)
    const outcome = await Promise.race([polished, skipSignal])
    return typeof outcome === 'string' ? text : polishedOrRaw(outcome, text)
  }

  const promise = request().then(
    (finalText) => {
      settled = true
      return finalText
    },
    () => {
      settled = true
      return text
    }
  )

  return {
    promise,
    skip: () => {
      if (skipped || settled) return
      skipped = true
      abort.abort()
      resolveSkip(text)
      if (requestId === null) return
      try {
        void deps.cancelPolish(requestId).catch(() => undefined)
      } catch {
        // Best-effort abort: a synchronous bridge throw must not abort `dispose()` mid-cleanup.
      }
    },
  }
}
