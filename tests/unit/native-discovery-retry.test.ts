import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const hoisted = vi.hoisted(() => ({
  pathDir: '',
  execHandler: null as
    | null
    | ((
        file: string,
        args: string[],
        options: Record<string, unknown>,
        cb: (err: unknown, out: string, stderr: string) => void
      ) => void),
}))

// Hermetic fake PATH dir with real stub executables (never spawned: execFile is mocked below), so
// the shared default instance is exercised through its real locate/stat path.
vi.mock('../../src/kernel/paths.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/kernel/paths.ts')>()),
  discoverUserPath: async () => hoisted.pathDir,
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const wrapped = ((...all: unknown[]) => {
    if (hoisted.execHandler) {
      hoisted.execHandler(...(all as [string, string[], Record<string, unknown>, never]))
      return {}
    }
    return (actual.execFile as unknown as (...a: unknown[]) => unknown)(...all)
  }) as typeof actual.execFile
  return { ...actual, default: actual, execFile: wrapped }
})

import { buildNativeCatalog } from '../../src/kernel/native-catalog.ts'
import * as discovery from '../../src/kernel/native-discovery.ts'
import * as nativeLaunch from '../../src/kernel/native-launch.ts'

type Step = { error?: unknown; stdout?: string; stderr?: string }

const HELP = 'Options:\n  --effort <level>\n    (low, medium, high)\n'
const VERSION = '2.1.346 (Claude Code)\n'
const MODELS = JSON.stringify({
  models: [
    { slug: 'sample-model', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
  ],
})
const timeoutErr = (code = 'ETIMEDOUT') =>
  Object.assign(new Error('Command timed out'), { killed: true, code, signal: 'SIGKILL' })
const errnoErr = (code: string) =>
  Object.assign(new Error(`spawn ${code}`), { code, killed: false })
const exitErr = (code: number) => Object.assign(new Error(`exit ${code}`), { code, killed: false })

interface Setup {
  script?: (args: string[], callIndex: number) => Step
  locate?: (brand: string) => null | { binary: string; mtimeMs: number; size: number }
  stampMs?: number
  readBudgetMs?: number
  simulateTimeouts?: boolean
  hold?: boolean
}

const homes: string[] = []

const make = (deps: Setup) => {
  let stampMs = deps.stampMs ?? 111
  let clock = 50_000
  const calls: Array<{ args: string; timeout: number; killSignal: unknown }> = []
  const sleeps: number[] = []
  const remembered = new Map<string, string[]>()
  const cleared: string[] = []
  const logs: Array<{ message: string; meta: Record<string, unknown> }> = []
  const pending: Array<() => void> = []
  const factory = (
    discovery as unknown as {
      createTrustedDiscovery: (d: Record<string, unknown>) => {
        read: (
          brand: string,
          opts?: { refresh?: boolean }
        ) => Promise<null | {
          version: string | null
          effort_levels: string[] | null
          models: Array<{ id: string; effort_levels: string[] }> | null
          unavailable: Array<{ what: string; reason: string }>
        }>
        models: (brand: string) => unknown
        diagnostics: (brand?: string) => Array<Record<string, unknown>>
      }
    }
  ).createTrustedDiscovery
  const api = factory({
    platform: 'darwin',
    now: () => clock,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      clock += ms
    },
    locateCli: async (brand: string) =>
      deps.locate
        ? deps.locate(brand)
        : { binary: `/nonexistent/studio-fake/bin/${brand}`, mtimeMs: stampMs, size: 42 },
    execFile: (
      _f: string,
      args: string[],
      options: Record<string, unknown>,
      cb: (e: unknown, out: string, s: string) => void
    ) => {
      const index = calls.length
      calls.push({
        args: args.join(' '),
        timeout: options.timeout as number,
        killSignal: options.killSignal,
      })
      const reply = () => {
        const step = deps.script?.(args, index) ?? { stdout: '' }
        // Deterministically model a full-timeout attempt consuming its clamped budget.
        const killed =
          (step.error as { killed?: unknown } | null)?.killed === true ||
          (step.error as { code?: unknown } | null)?.code === 'ETIMEDOUT'
        if (deps.simulateTimeouts && killed) clock += options.timeout as number
        cb(step.error ?? null, step.stdout ?? '', step.stderr ?? '')
      }
      if (deps.hold) pending.push(reply)
      else reply()
    },
    makeHome: () => {
      const dir = mkdtempSync(join(tmpdir(), 'tooling-nd-retry-'))
      homes.push(dir)
      return dir
    },
    remember: (b: string, m: string | null, l: string[]) =>
      remembered.set(`${b}:${m ?? '*'}`, [...l]),
    clearRemembered: (b: string) => {
      cleared.push(b)
      for (const k of [...remembered.keys()]) if (k.startsWith(`${b}:`)) remembered.delete(k)
    },
    log: (message: string, meta: Record<string, unknown>) => logs.push({ message, meta }),
    ...(deps.readBudgetMs !== undefined ? { readBudgetMs: deps.readBudgetMs } : {}),
  })
  const bumpStamp = (ms: number) => {
    stampMs = ms
  }
  return { api, calls, sleeps, remembered, cleared, logs, pending, bumpStamp }
}

const normalScript = (args: string[]): Step =>
  args[0] === '--help'
    ? { stdout: HELP }
    : args[0] === '--version'
      ? { stdout: VERSION }
      : { stdout: '' }

afterEach(() => {
  hoisted.execHandler = null
  hoisted.pathDir = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const brand of ['claude', 'codex']) nativeLaunch.clearEffortLevels(brand)
})

const posixOnly = it.skipIf(process.platform === 'win32')
const installStubBinaries = (brands: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'tooling-nd-fakebin-'))
  homes.push(dir)
  for (const brand of brands) {
    const file = join(dir, brand)
    writeFileSync(file, '#!/bin/sh\nexit 0\n')
    chmodSync(file, 0o755)
  }
  hoisted.pathDir = dir
  return dir
}

describe('trusted CLI discovery retry, budget & cache semantics (#29)', () => {
  posixOnly(
    'default instance: retries one timed-out help read and recovers hints (RED pre-#29)',
    async () => {
      installStubBinaries(['claude'])
      let calls = 0
      hoisted.execHandler = (_f, args, opts, cb) => {
        calls += 1
        expect(opts.killSignal).toBe('SIGKILL')
        if (calls === 1) cb(timeoutErr(), '', '')
        else cb(null, args[0] === '--help' ? HELP : VERSION, '')
      }
      const facts = await discovery.readTrustedHelp('claude', { refresh: true })
      expect(calls).toBeGreaterThanOrEqual(2)
      expect(facts?.effort_levels).toEqual(['low', 'medium', 'high'])
    }
  )

  posixOnly(
    'default instance: exhausted timeouts keep same-binary hints and expose diagnostics (RED pre-#29)',
    async () => {
      installStubBinaries(['claude'])
      let mode: 'ok' | 'timeout' = 'ok'
      hoisted.execHandler = (_f, args, _o, cb) => {
        if (mode === 'timeout' && args[0] === '--help') cb(timeoutErr(), '', '')
        else cb(null, args[0] === '--help' ? HELP : VERSION, '')
      }
      const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      expect(
        (await discovery.readTrustedHelp('claude', { refresh: true }))?.effort_levels
      ).toHaveLength(3)
      mode = 'timeout'
      expect(await discovery.readTrustedHelp('claude', { refresh: true })).toBeNull()
      expect(nativeLaunch.knownEffortLevels('claude', null)).toEqual(['low', 'medium', 'high'])
      expect(discovery.readTrustedDiscoveryDiagnostics('claude')[0]).toMatchObject({
        kind: 'transient_exhausted',
        transient: true,
        attempts: 2,
      })
      expect(log).toHaveBeenCalledTimes(1)
      expect(await discovery.readTrustedHelp('claude')).toMatchObject({
        effort_levels: ['low', 'medium', 'high'],
      })
    }
  )

  it('keeps default per-attempt timeouts (5s help/version) + SIGKILL and recovers after one timeout', async () => {
    const h = make({
      script: (args, i) => (i === 0 ? { error: timeoutErr() } : normalScript(args)),
    })
    const facts = await h.api.read('claude', { refresh: true })
    expect(facts).toMatchObject({ version: '2.1.346', effort_levels: ['low', 'medium', 'high'] })
    expect(h.calls).toEqual([
      { args: '--help', timeout: 5_000, killSignal: 'SIGKILL' },
      { args: '--help', timeout: 5_000, killSignal: 'SIGKILL' },
      { args: '--version', timeout: 5_000, killSignal: 'SIGKILL' },
    ])
    expect(h.sleeps).toEqual([250])
    expect(h.remembered.get('claude:*')).toEqual(['low', 'medium', 'high'])
    expect(h.api.diagnostics('claude')).toEqual([])
  })

  it('never retries deterministic exits, ENOENT/EACCES, unsupported/missing binaries, or clean empty output', async () => {
    for (const error of [exitErr(1), errnoErr('ENOENT'), errnoErr('EACCES')]) {
      const h = make({ script: () => ({ error }) })
      expect(await h.api.read('claude', { refresh: true })).toBeNull()
      expect(h.calls.map((c) => c.args)).toEqual(['--help'])
      expect(h.sleeps).toEqual([])
      expect(h.api.diagnostics('claude')[0]).toMatchObject({ transient: false })
    }
    const empty = make({ script: () => ({ stdout: '   ' }) })
    expect(await empty.api.read('claude', { refresh: true })).toBeNull()
    expect(empty.calls).toHaveLength(1)
    expect(empty.sleeps).toEqual([])
    expect(empty.api.diagnostics('empty-only')).toEqual([])
    expect(empty.api.diagnostics('claude')[0]).toMatchObject({
      kind: 'empty_output',
      transient: false,
    })
    const unsupported = make({ script: normalScript })
    expect(await unsupported.api.read('not-a-brand', { refresh: true })).toBeNull()
    expect(unsupported.calls).toEqual([])
    const missing = make({ locate: () => null, script: normalScript })
    expect(await missing.api.read('claude', { refresh: true })).toBeNull()
    expect(missing.calls).toEqual([])
    expect(missing.cleared).toEqual(['claude'])
  })

  it('retries transient errnos (ETXTBSY/EAGAIN) once, caps attempts at 2 per command, and clamps budgets', async () => {
    const rec = make({
      script: (args, i) => (i === 0 ? { error: errnoErr('ETXTBSY') } : normalScript(args)),
    })
    expect((await rec.api.read('claude', { refresh: true }))?.effort_levels).toHaveLength(3)
    expect(rec.sleeps).toEqual([250])

    const stuck = make({
      script: () => ({ error: errnoErr('EAGAIN') }),
      readBudgetMs: 60_000,
    })
    expect(await stuck.api.read('claude', { refresh: true })).toBeNull()
    expect(stuck.calls.map((c) => c.args)).toEqual(['--help', '--help'])

    // Simulated full-timeout attempts (clock advances by clamped timeout): 6s budget clamps retry
    // attempt 2 to the remainder (5000 + 250 sleep + 750); 5.2s budget aborts before sleeping.
    const bounded = make({
      script: () => ({ error: timeoutErr() }),
      readBudgetMs: 6_000,
      simulateTimeouts: true,
    })
    expect(await bounded.api.read('claude', { refresh: true })).toBeNull()
    expect(bounded.calls.map((c) => c.timeout)).toEqual([5_000, 750])
    expect(bounded.sleeps).toEqual([250])
    expect(bounded.api.diagnostics('claude')[0]).toMatchObject({
      kind: 'transient_exhausted',
      transient: true,
      attempts: 2,
    })
    const aborted = make({
      script: () => ({ error: timeoutErr() }),
      readBudgetMs: 5_200,
      simulateTimeouts: true,
    })
    expect(await aborted.api.read('claude', { refresh: true })).toBeNull()
    expect(aborted.calls).toHaveLength(1)
    expect(aborted.sleeps).toEqual([])
    expect(aborted.api.diagnostics('claude')[0]).toMatchObject({
      kind: 'budget_exhausted',
      transient: true,
      attempts: 1,
    })
  })

  it('preserves same-stamp hints on transient exhaustion (never caching negatives), recovers next refresh, and never carries hints across stamp changes', async () => {
    let failHelp = false
    const h = make({
      script: (args) =>
        failHelp && args[0] === '--help' ? { error: timeoutErr() } : normalScript(args),
    })
    expect((await h.api.read('claude', { refresh: true }))?.effort_levels).toHaveLength(3)
    const callsAfterGood = h.calls.length
    const clearsAfterGood = h.cleared.length // good refresh may retire older entries
    failHelp = true
    expect(await h.api.read('claude', { refresh: true })).toBeNull()
    expect(h.api.diagnostics('claude')[0]).toMatchObject({
      kind: 'transient_exhausted',
      transient: true,
      attempts: 2,
    })
    expect(h.remembered.get('claude:*')).toEqual(['low', 'medium', 'high'])
    expect(h.cleared).toHaveLength(clearsAfterGood)
    expect((await h.api.read('claude'))?.effort_levels).toHaveLength(3)
    expect(h.calls).toHaveLength(callsAfterGood + 2) // non-refresh cache hit adds zero calls

    failHelp = false
    expect((await h.api.read('claude', { refresh: true }))?.effort_levels).toHaveLength(3)
    expect(h.api.diagnostics('claude')).toEqual([])

    // Stamp change: prior hints are NOT retained (retired + re-read; transient failure keeps none).
    const m = make({
      script: (args) =>
        failHelp && args[0] === '--help' ? { error: timeoutErr() } : normalScript(args),
    })
    expect((await m.api.read('claude', { refresh: true }))?.effort_levels).toHaveLength(3)
    m.bumpStamp(222)
    failHelp = true
    expect(await m.api.read('claude', { refresh: true })).toBeNull()
    expect(m.remembered.has('claude:*')).toBe(false)
    expect(m.cleared.length).toBeGreaterThanOrEqual(1)
  })

  it('clears hints on deterministic failure and keeps transient catalog recovery with unchanged unavailable format', async () => {
    let mode: 'ok' | 'exit1' = 'ok'
    const h = make({
      script: (args) =>
        mode === 'exit1' && args[0] === '--help' ? { error: exitErr(1) } : normalScript(args),
    })
    expect((await h.api.read('claude', { refresh: true }))?.effort_levels).toHaveLength(3)
    mode = 'exit1'
    expect(await h.api.read('claude', { refresh: true })).toBeNull()
    expect(h.remembered.has('claude:*')).toBe(false)
    expect(h.api.diagnostics('claude')[0]).toMatchObject({ transient: false })

    let failCatalogOnce = true
    const codex = make({
      script: (args) => {
        if (args[0] === 'debug') {
          if (failCatalogOnce) {
            failCatalogOnce = false
            return { error: timeoutErr() }
          }
          return { stdout: MODELS }
        }
        return { stdout: 'Usage: codex -c, --config <key=value>' }
      },
    })
    const ok = await codex.api.read('codex', { refresh: true })
    expect(ok?.models).toEqual([{ id: 'sample-model', effort_levels: ['low', 'high'] }])
    expect(ok?.unavailable).toEqual([])
    expect(codex.sleeps).toEqual([250])

    const failingCatalog = make({
      script: (args) =>
        args[0] === 'debug' ? { error: timeoutErr() } : { stdout: 'Usage: codex' },
    })
    const partial = await failingCatalog.api.read('codex', { refresh: true })
    expect(partial?.models).toBeNull()
    expect(partial?.unavailable).toEqual([
      {
        what: 'per-model effort levels',
        reason: '`codex debug models` could not be read offline in an isolated home.',
      },
    ])
    expect(failingCatalog.api.diagnostics('codex')[0]).toMatchObject({ transient: true })
  })

  it('coalesces concurrent refreshes, arms no timers after settle, and emits metadata-only log-once diagnostics', async () => {
    const h = make({ hold: true, script: (args) => normalScript(args) })
    const all = Array.from({ length: 5 }, () => h.api.read('claude', { refresh: true }))
    await vi.waitFor(() => expect(h.calls).toHaveLength(1))
    let settled = false
    const done = Promise.all(all).then((list) => {
      settled = true
      return list
    })
    for (let guard = 0; !settled && guard < 100; guard += 1) {
      h.pending.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const results = await done
    expect(results).toHaveLength(5)
    for (const facts of results) expect(facts?.effort_levels).toHaveLength(3)
    expect(h.calls.map((c) => c.args)).toEqual(['--help', '--version'])

    vi.useFakeTimers()
    expect(vi.getTimerCount()).toBe(0)
    let calls = 0
    const factory = (
      discovery as unknown as {
        createTrustedDiscovery: (d: Record<string, unknown>) => {
          read: (
            b: string,
            o: { refresh: boolean }
          ) => Promise<{ effort_levels: string[] | null } | null>
        }
      }
    ).createTrustedDiscovery
    const inst = factory({
      platform: 'darwin',
      locateCli: async () => ({ binary: '/bin/claude', mtimeMs: 1, size: 1 }),
      execFile: (
        _f: string,
        args: string[],
        _o: unknown,
        cb: (e: unknown, o: string, s: string) => void
      ) => {
        calls += 1
        const step = normalScript(args)
        cb(calls === 1 ? timeoutErr() : null, step.stdout ?? '', '')
      },
      makeHome: () => {
        const d = mkdtempSync(join(tmpdir(), 'tooling-nd-timer-'))
        homes.push(d)
        return d
      },
      remember: () => undefined,
      clearRemembered: () => undefined,
      log: () => undefined,
    })
    const read = inst.read('claude', { refresh: true })
    await vi.advanceTimersByTimeAsync(250)
    expect((await read)?.effort_levels).toHaveLength(3)
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()

    const failing = make({ script: () => ({ error: timeoutErr() }) })
    await failing.api.read('claude', { refresh: true })
    await failing.api.read('claude', { refresh: true })
    expect(failing.logs).toHaveLength(1)
    const diag = failing.api.diagnostics('claude')[0]
    expect(diag).toMatchObject({
      brand: 'claude',
      kind: 'transient_exhausted',
      command: '--help',
      attempts: 2,
      transient: true,
    })
    expect(JSON.stringify({ logs: failing.logs, diag })).not.toMatch(
      /\/nonexistent\/studio-fake|tooling-nd-retry-/
    )
  })

  posixOnly(
    'catalog reason: enriched only for transient timeouts, legacy generic copy kept otherwise',
    async () => {
      installStubBinaries(['claude'])
      const db = new StudioDb(':memory:')
      const pty = new PtyManager(
        db,
        { onTerminal: () => undefined, onNodesChanged: () => undefined },
        () => ({})
      )
      pty.start = async () => undefined
      const noop = () => undefined
      const service = new StudioService(db, pty, {
        projects: noop,
        tasks: noop,
        nodes: noop,
        presets: noop,
      })
      const workDir = mkdtempSync(join(tmpdir(), 'tooling-nd-work-'))
      homes.push(workDir)
      try {
        const project = service.createProject({ name: 'p', root_dir: workDir })
        const { root } = await service.createTask({
          project_id: project.id,
          name: 't',
          preset_id: 'claude',
        })
        const node = service.requireNode(root.id)
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        hoisted.execHandler = (_f, _a, _o, cb) => cb(timeoutErr(), '', '')
        const transient = await buildNativeCatalog(service, node, { refresh: true, observe: false })
        const transientReason = transient.unavailable.find((r) => r.what === 'CLI help')?.reason
        expect(transientReason).toMatch(/^The trusted CLI help could not be read \(.+\)\.$/)
        expect(transientReason).toMatch(/timed out|retry/i)

        hoisted.execHandler = (_f, _a, _o, cb) => cb(exitErr(1), '', '')
        const deterministic = await buildNativeCatalog(service, node, {
          refresh: true,
          observe: false,
        })
        expect(deterministic.unavailable.find((r) => r.what === 'CLI help')?.reason).toBe(
          'The trusted CLI help could not be read.'
        )
      } finally {
        db.close()
      }
    }
  )
})
