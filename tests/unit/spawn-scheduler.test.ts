import { afterEach, describe, expect, it, vi } from 'vitest'
import { SpawnScheduler } from '../../src/kernel/spawn-scheduler.ts'

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SpawnScheduler', () => {
  it('bounds concurrency with a FIFO semaphore and releases slots on failure', async () => {
    const scheduler = new SpawnScheduler({ maxConcurrent: 2 })
    const gates = Array.from({ length: 4 }, () => deferred<string>())
    const started: string[] = []
    const launch = (index: number) =>
      scheduler.run(`n-${index}`, () => {
        started.push(`n-${index}`)
        const gate = gates[index]
        if (!gate) throw new Error('missing gate')
        return gate.promise
      })

    const runs = [launch(0), launch(1), launch(2), launch(3)]
    await Promise.resolve()
    expect(started).toEqual(['n-0', 'n-1'])
    expect(scheduler.activeCount).toBe(2)
    expect(scheduler.queuedCount).toBe(2)

    gates[0]?.resolve('a')
    await expect(runs[0]).resolves.toBe('a')
    await Promise.resolve()
    expect(started).toEqual(['n-0', 'n-1', 'n-2'])
    expect(scheduler.activeCount).toBe(2)
    expect(scheduler.queuedCount).toBe(1)

    gates[1]?.reject(new Error('boom'))
    await expect(runs[1]).rejects.toThrow('boom')
    await Promise.resolve()
    expect(started).toEqual(['n-0', 'n-1', 'n-2', 'n-3'])

    gates[2]?.resolve('c')
    gates[3]?.resolve('d')
    await Promise.all([runs[2], runs[3]])
    expect(scheduler.activeCount).toBe(0)
    expect(scheduler.queuedCount).toBe(0)
  })

  it('coalesces concurrent starts for the same node into a single flight', async () => {
    const scheduler = new SpawnScheduler()
    const gate = deferred<number>()
    const task = vi.fn(() => gate.promise)

    const first = scheduler.run('node-1', task)
    const second = scheduler.run('node-1', task)
    expect(scheduler.hasInflight('node-1')).toBe(true)
    expect(first).toBe(second)

    gate.resolve(42)
    await expect(first).resolves.toBe(42)
    expect(task).toHaveBeenCalledTimes(1)
    expect(scheduler.hasInflight('node-1')).toBe(false)

    await expect(scheduler.run('node-1', async () => 7)).resolves.toBe(7)
    expect(task).toHaveBeenCalledTimes(1)

    await expect(
      scheduler.run('node-err', async () => {
        throw new Error('spawn failed')
      })
    ).rejects.toThrow('spawn failed')
    expect(scheduler.hasInflight('node-err')).toBe(false)
  })

  it('computes capped exponential backoff with deterministic jitter', () => {
    const scheduler = new SpawnScheduler({
      baseDelayMs: 100,
      maxDelayMs: 350,
      jitterRatio: 0.2,
      random: () => 0.5,
    })
    expect(scheduler.backoffDelayMs(0)).toBe(100)
    expect(scheduler.backoffDelayMs(1)).toBe(200)
    expect(scheduler.backoffDelayMs(2)).toBe(350)
    expect(scheduler.backoffDelayMs(5)).toBe(350)
    expect(scheduler.backoffDelayMs(3, 0)).toBe(0)

    const high = new SpawnScheduler({
      baseDelayMs: 100,
      maxDelayMs: 400,
      jitterRatio: 0.2,
      random: () => 1,
    })
    const low = new SpawnScheduler({
      baseDelayMs: 100,
      maxDelayMs: 400,
      jitterRatio: 0.2,
      random: () => 0,
    })
    expect(high.backoffDelayMs(1)).toBe(240)
    expect(low.backoffDelayMs(1)).toBe(160)
  })

  it('retries transient errors outside the concurrency slot until success', async () => {
    vi.useFakeTimers()
    const scheduler = new SpawnScheduler({
      maxConcurrent: 1,
      baseDelayMs: 100,
      jitterRatio: 0,
      maxAttempts: 3,
    })
    let calls = 0
    const run = scheduler.retry(async () => {
      return scheduler.run('n-1', async () => {
        calls += 1
        if (calls < 3) throw new Error('HTTP 503 service unavailable')
        return 'ok'
      })
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    expect(scheduler.activeCount).toBe(0)

    await vi.advanceTimersByTimeAsync(100)
    expect(calls).toBe(2)
    expect(scheduler.activeCount).toBe(0)

    await vi.advanceTimersByTimeAsync(200)
    await expect(run).resolves.toBe('ok')
    expect(calls).toBe(3)
  })

  it('honors injected shouldRetry and classifies non-retryable errors by default', async () => {
    vi.useFakeTimers()
    const custom = vi.fn(() => false)
    const scheduler = new SpawnScheduler({ baseDelayMs: 50, maxAttempts: 4, shouldRetry: custom })
    let customCalls = 0
    await expect(
      scheduler.retry(async () => {
        customCalls += 1
        throw new Error('HTTP 503 service unavailable')
      })
    ).rejects.toThrow('503')
    expect(customCalls).toBe(1)
    expect(custom).toHaveBeenCalledTimes(1)

    const defaults = new SpawnScheduler({ baseDelayMs: 50, maxAttempts: 3 })
    for (const message of ['connect ECONNREFUSED 127.0.0.1:9000', 'model_not_found']) {
      let calls = 0
      await expect(
        defaults.retry(async () => {
          calls += 1
          throw new Error(message)
        })
      ).rejects.toThrow(message)
      expect(calls).toBe(1)
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  it('interrupts an in-flight backoff immediately when runAborted resolves', async () => {
    vi.useFakeTimers()
    const scheduler = new SpawnScheduler({ baseDelayMs: 5000, jitterRatio: 0, maxAttempts: 3 })
    const aborted = deferred<void>()
    let cancelled = false
    let calls = 0
    const run = scheduler.retry(
      async () => {
        calls += 1
        throw new Error('request timed out')
      },
      { isCancelled: () => cancelled, runAborted: aborted.promise }
    )
    const observed = run.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(10)
    expect(calls).toBe(1)
    expect(vi.getTimerCount()).toBe(1)

    cancelled = true
    aborted.resolve()
    const error = await observed
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('request timed out')
    expect(calls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
