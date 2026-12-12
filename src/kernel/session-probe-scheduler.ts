const STARTUP_FAST_MS = 12_000
const SIGNAL_FAST_MS = 2_500
const OUTPUT_TAIL_MS = 1_800
const FAST_POLL_MS = 350
const OUTPUT_POLL_MS = 1_000

export interface SessionProbeScheduler {
  noteOutput: () => void
  noteSessionSignal: () => void
  stop: () => void
  done: Promise<void>
}

/**
 * Probes on a 350ms cadence during startup and right after session signals (/clear, prompt
 * submit), follows terminal output on a 1s cadence (leaving two trailing probes after the last
 * chunk for late transcript flushes), and sleeps with no timer while quiet.
 */
export const createSessionProbeScheduler = (input: {
  probe: () => void
  enabled: boolean
  timeoutMs?: number
  signal: AbortSignal
}): SessionProbeScheduler => {
  const { probe, enabled, timeoutMs, signal } = input
  const deadline = timeoutMs ? Date.now() + timeoutMs : Number.POSITIVE_INFINITY
  let stopped = false
  let fastUntil = Date.now() + STARTUP_FAST_MS
  let activeUntil = timeoutMs ? deadline : fastUntil
  let timer: NodeJS.Timeout | null = null
  let dueAt = 0
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  const clearTimer = () => {
    if (timer) clearTimeout(timer)
    timer = null
    dueAt = 0
  }

  const stop = () => {
    stopped = true
    clearTimer()
    resolveDone()
  }

  const schedule = (delayMs: number) => {
    if (stopped || signal.aborted || Date.now() >= deadline) return
    const target = Date.now() + delayMs
    if (timer && dueAt <= target) return
    clearTimer()
    dueAt = target
    timer = setTimeout(tick, delayMs)
    timer.unref?.()
  }

  const tick = () => {
    clearTimer()
    if (stopped || signal.aborted) {
      stop()
      return
    }
    probe()
    const now = Date.now()
    if (now >= deadline) {
      stop()
      return
    }
    if (now < fastUntil) schedule(FAST_POLL_MS)
    else if (now < activeUntil) schedule(OUTPUT_POLL_MS)
  }

  if (!enabled || signal.aborted || Date.now() >= deadline) {
    stop()
  } else {
    signal.addEventListener('abort', stop, { once: true })
    probe()
    schedule(FAST_POLL_MS)
  }

  return {
    noteOutput: () => {
      activeUntil = Math.max(activeUntil, Date.now() + OUTPUT_TAIL_MS)
      schedule(Date.now() < fastUntil ? FAST_POLL_MS : OUTPUT_POLL_MS)
    },
    noteSessionSignal: () => {
      const now = Date.now()
      fastUntil = Math.max(fastUntil, now + SIGNAL_FAST_MS)
      activeUntil = Math.max(activeUntil, fastUntil)
      schedule(FAST_POLL_MS)
    },
    stop,
    done,
  }
}
