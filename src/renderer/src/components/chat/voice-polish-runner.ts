import type {
  VoicePolishFallbackReason,
  VoicePolishInput,
  VoicePolishResult,
} from '../../../../shared/voice-polish.ts'

export interface VoicePolishRunnerDeps {
  isPolishActive: () => Promise<boolean>
  polish: (input: VoicePolishInput, signal?: AbortSignal) => Promise<VoicePolishResult>
  cancelPolish: (requestId: string) => Promise<unknown>
  createRequestId?: () => string
}

// 'skipped' marks a user-initiated skip (not a provider/guard fallback reason).
export type VoicePolishOutcomeReason = VoicePolishFallbackReason | 'skipped' | null

export interface VoicePolishOutcome {
  text: string
  raw: string
  polished: boolean
  reason: VoicePolishOutcomeReason
  elapsedMs: number
}

export interface VoicePolishRunOptions {
  // Invoked only once polish is confirmed active and about to run (prevents a premature
  // 'polishing' flash while activation/settings resolution is still pending or inactive).
  onStart?: () => void
}

export interface VoicePolishHandle {
  promise: Promise<VoicePolishOutcome>
  skip: () => void
}

const noop = () => {}

let requestSeq = 0

const nextRequestId = (): string => {
  requestSeq += 1
  return `vp-${Date.now().toString(36)}-${requestSeq}`
}

const rawOutcome = (
  raw: string,
  reason: VoicePolishOutcomeReason = null,
  elapsedMs = 0
): VoicePolishOutcome => ({ text: raw, raw, polished: false, reason, elapsedMs })

const polishedOrRaw = (result: VoicePolishResult | null, raw: string): VoicePolishOutcome => {
  const text = result?.text
  const elapsedMs = typeof result?.elapsed_ms === 'number' ? result.elapsed_ms : 0
  if (result?.polished && typeof text === 'string' && text.trim()) {
    return { text, raw, polished: true, reason: null, elapsedMs }
  }
  return rawOutcome(raw, result?.reason ?? 'bad_response', elapsedMs)
}

export const runVoicePolish = (
  text: string,
  deps: VoicePolishRunnerDeps,
  options: VoicePolishRunOptions = {}
): VoicePolishHandle => {
  if (!text.trim()) {
    return { promise: Promise.resolve(rawOutcome(text, 'empty_input')), skip: noop }
  }

  const abort = new AbortController()
  let requestId: string | null = null
  let skipped = false
  let settled = false
  let resolveSkip: (raw: VoicePolishOutcome) => void = noop
  const skipSignal = new Promise<VoicePolishOutcome>((resolve) => {
    resolveSkip = resolve
  })

  const request = async (): Promise<VoicePolishOutcome> => {
    const active = await Promise.race([
      deps.isPolishActive().then(
        (value) => ({ value, skipped: false }),
        () => ({ value: false, skipped: false })
      ),
      skipSignal.then(() => ({ value: false, skipped: true })),
    ])
    if (skipped || active.skipped) return rawOutcome(text, 'skipped')
    if (!active.value) return rawOutcome(text, 'inactive')
    const id = (deps.createRequestId ?? nextRequestId)()
    requestId = id
    options.onStart?.()
    const polished = deps
      .polish({ request_id: id, text }, abort.signal)
      .then((result) => polishedOrRaw(result, text))
      .catch(() => rawOutcome(text, abort.signal.aborted ? 'aborted' : 'network_error'))
    return Promise.race([polished, skipSignal])
  }

  const promise = request().then(
    (outcome) => {
      settled = true
      return outcome
    },
    () => {
      settled = true
      return rawOutcome(text, abort.signal.aborted ? 'aborted' : 'network_error')
    }
  )

  return {
    promise,
    skip: () => {
      if (skipped || settled) return
      skipped = true
      abort.abort()
      resolveSkip(rawOutcome(text, 'skipped'))
      if (requestId === null) return
      try {
        void deps.cancelPolish(requestId).catch(() => undefined)
      } catch {}
    },
  }
}
