import { classifySpawnError } from './spawn-error-classifier.ts'

export interface SpawnSchedulerOptions {
  maxConcurrent?: number
  baseDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
  maxAttempts?: number
  shouldRetry?: (error: unknown) => boolean
  random?: () => number
}

export interface BackoffOptions {
  baseDelayMs?: number
  isCancelled?: () => boolean
  runAborted?: Promise<void>
}

export interface RetryOptions extends BackoffOptions {
  maxAttempts?: number
  shouldRetry?: (error: unknown) => boolean
}

export class SpawnScheduler {
  private readonly maxConcurrent: number
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly jitterRatio: number
  private readonly maxAttempts: number
  private readonly shouldRetry: (error: unknown) => boolean
  private readonly random: () => number
  private readonly inflight = new Map<string, Promise<unknown>>()
  private readonly waiters: Array<() => void> = []
  private active = 0

  constructor(options: SpawnSchedulerOptions = {}) {
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 4))
    this.baseDelayMs = Math.max(0, options.baseDelayMs ?? 250)
    this.maxDelayMs = Math.max(this.baseDelayMs, options.maxDelayMs ?? 5000)
    this.jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? 0.2))
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 2))
    this.shouldRetry = options.shouldRetry ?? ((error) => classifySpawnError(error).retryable)
    this.random = options.random ?? Math.random
  }

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.waiters.length
  }

  hasInflight(key: string): boolean {
    return this.inflight.has(key)
  }

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key)
    if (existing) return existing as Promise<T>
    const promise = this.withSlot(task).finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key)
    })
    this.inflight.set(key, promise)
    return promise
  }

  async retry<T>(task: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
    const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? this.maxAttempts))
    const shouldRetry = options.shouldRetry ?? this.shouldRetry
    for (let attempt = 0; ; attempt++) {
      try {
        return await task(attempt)
      } catch (error) {
        if (attempt + 1 >= maxAttempts || options.isCancelled?.() || !shouldRetry(error)) {
          throw error
        }
        if (!(await this.waitBackoff(attempt, options))) throw error
      }
    }
  }

  backoffDelayMs(attempt: number, baseDelayMs = this.baseDelayMs): number {
    if (baseDelayMs <= 0) return 0
    const ceiling = Math.min(this.maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt))
    const jitter = (this.random() * 2 - 1) * this.jitterRatio
    return Math.max(0, Math.round(ceiling * (1 + jitter)))
  }

  async waitBackoff(attempt: number, options: BackoffOptions = {}): Promise<boolean> {
    if (options.isCancelled?.()) return false
    const ms = this.backoffDelayMs(attempt, options.baseDelayMs ?? this.baseDelayMs)
    if (ms > 0) {
      await new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | null = null
        const finish = () => {
          if (timer) clearTimeout(timer)
          resolve()
        }
        timer = setTimeout(finish, ms)
        timer.unref?.()
        void options.runAborted?.then(finish)
      })
    }
    return !options.isCancelled?.()
  }

  private async withSlot<T>(task: () => Promise<T>): Promise<T> {
    const release = await this.acquire()
    try {
      return await task()
    } finally {
      release()
    }
  }

  private acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1
      return Promise.resolve(() => this.release())
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active += 1
        resolve(() => this.release())
      })
    })
  }

  private release(): void {
    this.active -= 1
    this.waiters.shift()?.()
  }
}
