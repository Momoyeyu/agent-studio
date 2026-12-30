import type { VoicePolishInput, VoicePolishResult } from '../../../../shared/voice-polish.ts'

export interface VoicePolishRunnerDeps {
  isPolishActive: () => Promise<boolean>
  polish: (input: VoicePolishInput, signal?: AbortSignal) => Promise<VoicePolishResult>
  cancelPolish: (requestId: string) => Promise<unknown>
  createRequestId?: () => string
}

export interface VoicePolishOutcome {
  text: string
  raw: string
  polished: boolean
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

export const runVoicePolish = (text: string, deps: VoicePolishRunnerDeps): VoicePolishHandle => {
  if (!text.trim()) return passthrough(text)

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
      } catch {}
    },
  }
}
