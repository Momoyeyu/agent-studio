import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodexNoDaemonProbe, type ExecFileProbe } from '../../src/kernel/codex-daemon.ts'

const CODEX_HELP = 'Usage: codex [OPTIONS]\n      --no-daemon  Run without daemon\n'
const LEGACY_HELP = 'Usage: codex [OPTIONS]\n  -c, --config <key=value>\n'
const BINARY = { execPath: '/tools/codex', mtimeMs: 1_000, ctimeMs: 10 }
const ENV = { PATH: '/tools' }

const timeoutError = (code = 'ETIMEDOUT') =>
  Object.assign(new Error('Command timed out'), { killed: true, code, signal: 'SIGKILL' })
const errnoError = (code: string) =>
  Object.assign(new Error(`spawn ${code}`), { code, killed: false })
const exitError = (status: number) =>
  Object.assign(new Error(`Command failed with code ${status}`), {
    code: status as unknown as string,
    killed: false,
  })

type ClockDeps = {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  retryDelayMs?: number
  transientCooldownMs?: number
  log?: (message: string, meta: Record<string, unknown>) => void
}

const buildProbe = (
  script: Array<
    (file: string, options: Record<string, unknown>, done: Parameters<ExecFileProbe>[3]) => void
  >,
  deps: ClockDeps & { resolveBinary?: () => typeof BINARY | null } = {}
) => {
  const calls: Array<{ file: string; timeout: number; killSignal: unknown }> = []
  const execFile: ExecFileProbe = (file, _args, options, callback) => {
    calls.push({ file, timeout: options.timeout, killSignal: options.killSignal })
    const step = script[Math.min(calls.length - 1, script.length - 1)]
    step?.(file, options, callback)
  }
  let clock = 10_000
  const sleeps: number[] = []
  const probe = new CodexNoDaemonProbe({
    execFile,
    resolveBinary: deps.resolveBinary ?? (() => BINARY),
    platform: 'linux',
    now: deps.now ?? (() => clock),
    sleep:
      deps.sleep ??
      (async (ms) => {
        sleeps.push(ms)
        clock += ms
      }),
    retryDelayMs: deps.retryDelayMs ?? 250,
    transientCooldownMs: deps.transientCooldownMs ?? 30_000,
    ...(deps.log ? { log: deps.log } : {}),
  })
  return {
    probe,
    calls,
    sleeps,
    advance: (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
}

const okWith =
  (text: string) => (_f: string, _o: Record<string, unknown>, done: Parameters<ExecFileProbe>[3]) =>
    done(null, text, '')
const failWith =
  (err: Error) => (_f: string, _o: Record<string, unknown>, done: Parameters<ExecFileProbe>[3]) =>
    done(err, '', '')

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CodexNoDaemonProbe timeout retry & cache hygiene (#28)', () => {
  it('recovers within one decision after a single first-exec timeout (1 bounded retry + delay)', async () => {
    const h = buildProbe([failWith(timeoutError()), okWith(CODEX_HELP)])
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(true)
    expect(h.calls).toHaveLength(2)
    expect(h.sleeps).toEqual([250])
    // Conclusive result is now cached: further lookups spawn nothing.
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(true)
    expect(h.calls).toHaveLength(2)
    expect(h.calls[0]).toEqual({ file: '/tools/codex', timeout: 2_000, killSignal: 'SIGKILL' })
    expect(h.calls[1]?.killSignal).toBe('SIGKILL')
  })

  it('never caches exhausted timeout negatives: fast cooldown fallback, then self-heals without binary change', async () => {
    let healthy = false
    const h = buildProbe([
      (_f, _o, done) => (healthy ? done(null, CODEX_HELP, '') : done(timeoutError(), '', '')),
    ])
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(false)
    expect(h.calls).toHaveLength(2) // hard-capped at 2 attempts
    // Within cooldown: returns existing fallback (unsupported) without re-spawning (bounded work).
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(false)
    expect(h.calls).toHaveLength(2)
    healthy = true
    h.advance(30_000)
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(true)
    expect(h.calls).toHaveLength(3) // succeeded on first attempt -> no retry sleep
    expect(h.sleeps).toEqual([250])
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(true)
    expect(h.calls).toHaveLength(3)
  })

  it('ignores transient cooldown when the binary changes, and still caches deterministic outcomes', async () => {
    let current = BINARY
    const h = buildProbe([failWith(timeoutError())], { resolveBinary: () => current })
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(false)
    expect(h.calls).toHaveLength(2)
    current = { execPath: '/tools/codex', mtimeMs: 2_000, ctimeMs: 20 }
    await h.probe.supportsNoDaemon('codex', ENV)
    expect(h.calls).toHaveLength(4) // new stamp re-probes immediately

    // Clean --help (exit 0) without the flag stays cached (1 call).
    const deterministic = buildProbe([okWith(LEGACY_HELP)])
    expect(await deterministic.probe.supportsNoDaemon('codex', ENV)).toBe(false)
    expect(await deterministic.probe.supportsNoDaemon('codex', ENV)).toBe(false)
    expect(deterministic.calls).toHaveLength(1)
    expect(deterministic.sleeps).toEqual([])
  })

  it('does not retry deterministic failures (nonzero exit, ENOENT/EINVAL sync) and caches their negatives', async () => {
    for (const err of [exitError(1), errnoError('ENOENT'), errnoError('EACCES')]) {
      const h = buildProbe([failWith(err)])
      expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(false)
      expect(h.calls).toHaveLength(1)
      expect(h.sleeps).toEqual([])
      expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(false)
      expect(h.calls).toHaveLength(1)
    }
    const syncThrow = new CodexNoDaemonProbe({
      execFile: () => {
        throw errnoError('EINVAL')
      },
      resolveBinary: () => BINARY,
      platform: 'linux',
    })
    expect(await syncThrow.supportsNoDaemon('codex', ENV)).toBe(false)
  })

  it('retries transient errnos (EAGAIN / ETXTBSY) once with bounded backoff', async () => {
    for (const code of ['EAGAIN', 'ETXTBSY']) {
      const h = buildProbe([failWith(errnoError(code)), okWith(CODEX_HELP)])
      expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(true)
      expect(h.calls).toHaveLength(2)
      expect(h.sleeps).toEqual([250])
    }
  })

  it('deduplicates concurrent callers onto a single probe sequence (no thundering herd)', async () => {
    const resolvers: Array<() => void> = []
    let attempt = 0
    const h = buildProbe([
      (_f, _o, done) => {
        attempt += 1
        const current = attempt
        resolvers.push(() => {
          if (current === 1) done(timeoutError(), '', '')
          else done(null, CODEX_HELP, '')
        })
      },
    ])
    const all = Array.from({ length: 8 }, () => h.probe.supportsNoDaemon('codex', ENV))
    await Promise.resolve()
    expect(h.calls).toHaveLength(1)
    resolvers.shift()?.()
    await vi.waitFor(() => expect(h.calls).toHaveLength(2))
    resolvers.shift()?.()
    const results = await Promise.all(all)
    expect(results).toEqual(Array.from({ length: 8 }, () => true))
    expect(h.calls).toHaveLength(2)
    expect(h.sleeps).toEqual([250])
  })

  it('logs exhausted timeout negatives once per signature (never logging paths/stdout) and resets after recovery', async () => {
    const logs: Array<{ message: string; meta: Record<string, unknown> }> = []
    let healthy = false
    let current = BINARY
    const h = buildProbe(
      [
        (_f, _o, done) =>
          healthy ? done(null, CODEX_HELP, '') : done(timeoutError(), 'DO-NOT-LOG-STDOUT', ''),
      ],
      { log: (message, meta) => logs.push({ message, meta }), resolveBinary: () => current }
    )
    await h.probe.supportsNoDaemon('codex', ENV)
    h.advance(30_000)
    await h.probe.supportsNoDaemon('codex', ENV) // still failing (same signature): deduped
    expect(logs).toHaveLength(1)
    expect(logs[0]?.meta).toMatchObject({ kind: 'timeout', attempts: 2, code: 'ETIMEDOUT' })
    expect(JSON.stringify(logs)).not.toMatch(/\/tools\/|DO-NOT-LOG-STDOUT/)

    healthy = true
    h.advance(30_000)
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(true)

    healthy = false
    current = { execPath: '/tools/codex', mtimeMs: 3_000, ctimeMs: 30 } // new episode on update
    expect(await h.probe.supportsNoDaemon('codex', ENV)).toBe(false)
    expect(logs).toHaveLength(2)
  })

  it('leaves no timers armed after settle under the default one-shot sleep (fake timers)', async () => {
    vi.useFakeTimers()
    expect(vi.getTimerCount()).toBe(0)
    let calls = 0
    const probe = new CodexNoDaemonProbe({
      execFile: (_f, _a, _o, cb) => {
        calls += 1
        cb(calls === 1 ? timeoutError() : null, calls === 1 ? '' : CODEX_HELP, '')
      },
      resolveBinary: () => BINARY,
      platform: 'linux',
    })
    const pending = probe.supportsNoDaemon('codex', ENV)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(250)
    expect(await pending).toBe(true)
    expect(calls).toBe(2)
    expect(vi.getTimerCount()).toBe(0)
  })
})
