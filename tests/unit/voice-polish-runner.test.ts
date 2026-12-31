import { describe, expect, it, vi } from 'vitest'
import {
  runVoicePolish,
  type VoicePolishOutcome,
  type VoicePolishRunnerDeps,
} from '../../src/renderer/src/components/chat/voice-polish-runner.ts'
import type { VoicePolishInput, VoicePolishResult } from '../../src/shared/voice-polish.ts'

const RAW = '呃那个我们明天开个会'
const POLISHED = '我们明天开个会。'

const polishedOutcome = (text = POLISHED, raw = RAW) => ({
  text,
  raw,
  polished: true,
  reason: null,
  elapsedMs: 120,
})
const rawOutcome = (
  raw = RAW,
  reason: VoicePolishOutcome['reason'] = 'network_error',
  elapsedMs = 0
) => ({ text: raw, raw, polished: false, reason, elapsedMs })

const polishedResult = (text: string, requestId = 'req-1'): VoicePolishResult => ({
  request_id: requestId,
  text,
  polished: true,
  reason: null,
  elapsed_ms: 120,
})

const createDeferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const createDeps = (overrides: Partial<VoicePolishRunnerDeps> = {}) => {
  const calls: Array<{ input: VoicePolishInput; signal?: AbortSignal }> = []
  const deps: VoicePolishRunnerDeps = {
    isPolishActive: vi.fn(async () => true),
    polish: vi.fn(async (input: VoicePolishInput, signal?: AbortSignal) => {
      calls.push({ input, signal })
      return polishedResult('我们明天开个会。', input.request_id)
    }),
    cancelPolish: vi.fn(async () => undefined),
    createRequestId: () => 'req-1',
    ...overrides,
  }
  return { deps, calls }
}

describe('runVoicePolish', () => {
  it('returns polished text on the happy path and forwards request_id, raw text, and a signal', async () => {
    const { deps, calls } = createDeps()
    const handle = runVoicePolish(RAW, deps)
    await expect(handle.promise).resolves.toEqual(polishedOutcome())
    expect(deps.polish).toHaveBeenCalledTimes(1)
    expect(calls[0]?.input).toEqual({ request_id: 'req-1', text: RAW })
    expect(calls[0]?.signal?.aborted).toBe(false)
    expect(deps.cancelPolish).not.toHaveBeenCalled()
  })

  it('generates a non-empty request_id when createRequestId is omitted', async () => {
    const { deps, calls } = createDeps({ createRequestId: undefined })
    await expect(runVoicePolish(RAW, deps).promise).resolves.toEqual(polishedOutcome())
    expect(calls[0]?.input.request_id).toMatch(/^vp-/)
  })

  it('makes zero polish/cancelPolish calls when polish is inactive', async () => {
    const { deps } = createDeps({ isPolishActive: vi.fn(async () => false) })
    const handle = runVoicePolish(RAW, deps)
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'inactive'))
    expect(deps.polish).not.toHaveBeenCalled()
    expect(deps.cancelPolish).not.toHaveBeenCalled()
    handle.skip()
    expect(deps.cancelPolish).not.toHaveBeenCalled()
  })

  it('treats an isPolishActive rejection as inactive with zero polish/cancelPolish calls', async () => {
    const { deps } = createDeps({
      isPolishActive: vi.fn(async () => {
        throw new Error('settings unavailable')
      }),
    })
    await expect(runVoicePolish(RAW, deps).promise).resolves.toEqual(rawOutcome(RAW, 'inactive'))
    expect(deps.polish).not.toHaveBeenCalled()
    expect(deps.cancelPolish).not.toHaveBeenCalled()
  })

  it.each(['', '   ', '\n\t '])('short-circuits blank input %j with zero calls', async (blank) => {
    const { deps } = createDeps()
    await expect(runVoicePolish(blank, deps).promise).resolves.toEqual(
      rawOutcome(blank, 'empty_input')
    )
    expect(deps.isPolishActive).not.toHaveBeenCalled()
    expect(deps.polish).not.toHaveBeenCalled()
    expect(deps.cancelPolish).not.toHaveBeenCalled()
  })

  it('falls back to raw text when polish rejects', async () => {
    const { deps } = createDeps({
      polish: vi.fn(async () => {
        throw new Error('provider 500')
      }),
    })
    await expect(runVoicePolish(RAW, deps).promise).resolves.toEqual(rawOutcome())
    expect(deps.cancelPolish).not.toHaveBeenCalled()
  })

  it.each([
    ['null result', null, rawOutcome(RAW, 'bad_response', 0)],
    [
      'missing text',
      { request_id: 'req-1', polished: false, reason: 'timeout', elapsed_ms: 5 },
      rawOutcome(RAW, 'timeout', 5),
    ],
    [
      'non-string text',
      { request_id: 'req-1', text: 42, polished: true, reason: null },
      rawOutcome(RAW, 'bad_response', 0),
    ],
    ['empty text', polishedResult(''), rawOutcome(RAW, 'bad_response', 120)],
    ['whitespace-only text', polishedResult('   \n '), rawOutcome(RAW, 'bad_response', 120)],
  ])('falls back to raw text on malformed/empty result (%s) preserving reason/elapsed', async (_label, malformed, expected) => {
    const { deps } = createDeps({
      polish: vi.fn(async () => malformed as unknown as VoicePolishResult),
    })
    await expect(runVoicePolish(RAW, deps).promise).resolves.toEqual(expected)
  })

  it('skip() aborts the signal, calls cancelPolish once, and resolves raw even if polish hangs', async () => {
    const hung = createDeferred<VoicePolishResult>()
    const signals: Array<AbortSignal | undefined> = []
    const { deps } = createDeps({
      polish: vi.fn((_input: VoicePolishInput, signal?: AbortSignal) => {
        signals.push(signal)
        return hung.promise
      }),
    })

    const handle = runVoicePolish(RAW, deps)
    await flush()
    expect(deps.polish).toHaveBeenCalledTimes(1)
    expect(signals[0]?.aborted).toBe(false)

    handle.skip()
    expect(signals[0]?.aborted).toBe(true)
    expect(deps.cancelPolish).toHaveBeenCalledTimes(1)
    expect(deps.cancelPolish).toHaveBeenCalledWith('req-1')
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))

    hung.resolve(polishedResult('迟到的润色结果'))
    await flush()
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))
  })

  it('skip() is idempotent and swallows cancelPolish rejections', async () => {
    const hung = createDeferred<VoicePolishResult>()
    const { deps } = createDeps({
      polish: vi.fn(() => hung.promise),
      cancelPolish: vi.fn(async () => {
        throw new Error('kernel gone')
      }),
    })
    const handle = runVoicePolish(RAW, deps)
    await flush()

    handle.skip()
    handle.skip()
    handle.skip()
    expect(deps.cancelPolish).toHaveBeenCalledTimes(1)
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))

    hung.reject(new Error('aborted'))
    await flush()
  })

  it('skip() settles immediately while isPolishActive is still pending, with zero polish calls', async () => {
    const gate = createDeferred<boolean>()
    const { deps } = createDeps({ isPolishActive: vi.fn(() => gate.promise) })
    const handle = runVoicePolish(RAW, deps)
    handle.skip()
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))
    gate.resolve(true)
    await flush()
    expect(deps.polish).not.toHaveBeenCalled()
    expect(deps.cancelPolish).not.toHaveBeenCalled()
  })

  it('skip() swallows a synchronous throw from cancelPolish', async () => {
    const hung = createDeferred<VoicePolishResult>()
    const { deps } = createDeps({
      polish: vi.fn(() => hung.promise),
      cancelPolish: vi.fn(() => {
        throw new Error('sync boom')
      }),
    })
    const handle = runVoicePolish(RAW, deps)
    await flush()

    expect(() => handle.skip()).not.toThrow()
    expect(deps.cancelPolish).toHaveBeenCalledTimes(1)
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))
  })

  it('commits raw with reason + elapsedMs when the provider reports a fallback', async () => {
    const { deps } = createDeps({
      polish: vi.fn(
        async (): Promise<VoicePolishResult> => ({
          request_id: 'req-1',
          text: '不应被采用的文本',
          polished: false,
          reason: 'server_error',
          elapsed_ms: 12,
        })
      ),
    })
    await expect(runVoicePolish(RAW, deps).promise).resolves.toEqual(
      rawOutcome(RAW, 'server_error', 12)
    )
  })

  it('invokes onStart only when polish actually starts (#25)', async () => {
    const inactive = createDeps({ isPolishActive: vi.fn(async () => false) })
    const onInactiveStart = vi.fn()
    await runVoicePolish(RAW, inactive.deps, { onStart: onInactiveStart }).promise
    expect(onInactiveStart).not.toHaveBeenCalled()

    const gate = createDeferred<boolean>()
    const preSkip = createDeps({ isPolishActive: vi.fn(() => gate.promise) })
    const onSkippedStart = vi.fn()
    const skippedHandle = runVoicePolish(RAW, preSkip.deps, { onStart: onSkippedStart })
    skippedHandle.skip()
    await expect(skippedHandle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))
    gate.resolve(true)
    await flush()
    expect(onSkippedStart).not.toHaveBeenCalled()

    const started = createDeps({ polish: vi.fn(() => new Promise<VoicePolishResult>(() => {})) })
    const onStart = vi.fn()
    const handle = runVoicePolish(RAW, started.deps, { onStart })
    await flush()
    expect(onStart).toHaveBeenCalledTimes(1)
    handle.skip()
    await expect(handle.promise).resolves.toEqual(rawOutcome(RAW, 'skipped'))
  })

  it('skip() after settle is a no-op and keeps the polished text', async () => {
    const { deps } = createDeps()
    const handle = runVoicePolish(RAW, deps)
    await expect(handle.promise).resolves.toEqual(polishedOutcome())
    handle.skip()
    expect(deps.cancelPolish).not.toHaveBeenCalled()
    await expect(handle.promise).resolves.toEqual(polishedOutcome())
  })
})
