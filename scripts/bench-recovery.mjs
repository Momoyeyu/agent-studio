#!/usr/bin/env node
/**
 * v0.6.3 recovery ruler (Route A cold restore + Route B1 daemon reattach + protocol fallback).
 *
 * Usage:
 *   node scripts/bench-recovery.mjs --runs 1 --total 45 --same-cwd 30 --busy 12 \
 *     --commit "$(git rev-parse --short HEAD)" --out $TD/perf-v063/baseline-recovery.raw.json
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, cpus, hostname, loadavg, platform, totalmem } from 'node:os'
import { acquireBenchLock, DEFAULT_LOCK_ROOT, releaseBenchLock } from './bench-lock.mjs'
import {
  cleanupSandbox,
  createSandbox,
  measureColdRecovery,
  measureDaemonReattach,
  measureProtocolMismatchFallback,
  REPO_ROOT,
  round,
  seedWorkspace,
} from './bench-recovery-harness.mjs'

const parseArgs = (argv) => {
  const out = {
    runs: 1,
    total: 45,
    sameCwd: 30,
    busy: 12,
    controlUnbound: 3,
    controlConflict: 2,
    timeoutMs: 420000,
    commit: '',
    out: '',
    baseline: '',
    lockDir: DEFAULT_LOCK_ROOT,
    noLock: false,
    keepSandbox: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--runs') out.runs = Math.max(1, Number(next()) || 1)
    else if (arg === '--total') out.total = Math.max(2, Number(next()) || 45)
    else if (arg === '--same-cwd') out.sameCwd = Math.max(0, Number(next()) || 0)
    else if (arg === '--busy') out.busy = Math.max(0, Number(next()) || 0)
    else if (arg === '--control-unbound') out.controlUnbound = Math.max(0, Number(next()) || 0)
    else if (arg === '--control-conflict') out.controlConflict = Math.max(0, Number(next()) || 0)
    else if (arg === '--timeout-ms') out.timeoutMs = Math.max(5000, Number(next()) || 420000)
    else if (arg === '--commit') out.commit = next()
    else if (arg === '--out') out.out = next()
    else if (arg === '--baseline') out.baseline = next()
    else if (arg === '--lock-dir') out.lockDir = next()
    else if (arg === '--no-lock') out.noLock = true
    else if (arg === '--keep-sandbox') out.keepSandbox = true
  }
  if (!out.commit) {
    out.commit =
      spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      }).stdout?.trim() || 'unknown'
  }
  return out
}

const median = (values) => {
  const nums = values
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b)
  if (nums.length === 0) return null
  const mid = Math.floor(nums.length / 2)
  return nums.length % 2 === 1 ? nums[mid] : round((nums[mid - 1] + nums[mid]) / 2)
}

const summarizeRouteA = (runs) => {
  const keys = [
    'kernel_bootstrap_ms',
    'first_pty_spawn_ms',
    'last_pty_spawn_ms',
    'last_pty_spawn_including_control_ms',
    'all_cli_ready_ms',
    'all_cli_ready_including_control_ms',
    'recovery_completed_ms',
    'resumed_count',
    'continued_count',
    'nodes_spawned',
    'nodes_cli_ready',
  ]
  const summary = Object.fromEntries(keys.map((k) => [k, median(runs.map((r) => r[k]))]))
  summary.same_cwd = Object.fromEntries(
    ['first_spawn_ms', 'last_spawn_ms', 'span_ms', 'mean_step_ms', 'projected_30_same_cwd_ms'].map(
      (k) => [k, median(runs.map((r) => r.same_cwd?.[k]))]
    )
  )
  return summary
}

const compareWithBaseline = (current, baseline) => {
  if (!baseline?.summary?.route_a) return null
  const ratios = {}
  for (const [key, value] of Object.entries(current)) {
    const base = baseline.summary.route_a[key]
    if (typeof value === 'number' && typeof base === 'number' && base > 0) {
      ratios[key] = round(value / base, 4)
    }
  }
  if (current.same_cwd && baseline.summary.route_a.same_cwd) {
    ratios.same_cwd = {}
    for (const [key, value] of Object.entries(current.same_cwd)) {
      const base = baseline.summary.route_a.same_cwd[key]
      if (typeof value === 'number' && typeof base === 'number' && base > 0) {
        ratios.same_cwd[key] = round(value / base, 4)
      }
    }
  }
  return ratios
}

const runPass = async (args, runIndex) => {
  const sandbox = createSandbox()
  try {
    const seeded = await seedWorkspace(sandbox, {
      total: args.total,
      sameCwd: args.sameCwd,
      busy: args.busy,
      controlUnbound: args.controlUnbound,
      controlConflict: args.controlConflict,
    })
    console.log(
      `[run ${runIndex + 1}/${args.runs}] seeded ${seeded.nodes.length} nodes (${seeded.sharedNames.length} same-cwd, ${seeded.busyNames.length} busy, ${seeded.controlNames.length} control) in ${(seeded.seedMs / 1000).toFixed(2)}s`
    )
    const routeA = await measureColdRecovery(sandbox, seeded, {
      timeoutMs: args.timeoutMs,
      label: `route-a run ${runIndex + 1}`,
    })
    const routeB1 = await measureDaemonReattach(sandbox, seeded)
    const protocolFallback = await measureProtocolMismatchFallback(sandbox, seeded)
    console.log(
      `[run ${runIndex + 1}/${args.runs}] route-a: last_spawn=${routeA.last_pty_spawn_ms}ms all_ready=${routeA.all_cli_ready_ms}ms same_cwd_step=${routeA.same_cwd.mean_step_ms}ms | route-b1: ${routeB1.supported ? `${routeB1.reattach_to_snapshot_and_history_ms}ms` : 'not-yet-implemented'} (loadavg=${loadavg()
        .map((v) => v.toFixed(2))
        .join(' ')})`
    )
    return {
      loadavg: loadavg(),
      route_a: routeA,
      route_b1: routeB1,
      protocol_fallback: protocolFallback,
    }
  } finally {
    if (!args.keepSandbox) cleanupSandbox(sandbox)
  }
}

const main = async () => {
  if (process.platform === 'win32' && process.cwd().startsWith('\\\\')) {
    process.chdir(REPO_ROOT)
  }
  const args = parseArgs(process.argv.slice(2))
  const lock = args.noLock
    ? null
    : await acquireBenchLock(
        args.lockDir,
        `bench-recovery runs=${args.runs} total=${args.total} sameCwd=${args.sameCwd}`
      )
  try {
    const runs = []
    for (let i = 0; i < args.runs; i += 1) {
      runs.push(await runPass(args, i))
    }
    const hostCpuLoadPct = await readHostCpuLoadPct()
    const b1Run = runs.find((r) => r.route_b1?.supported)?.route_b1 ?? runs[0]?.route_b1
    const fallbackRun =
      runs.find((r) => r.protocol_fallback?.supported)?.protocol_fallback ??
      runs[0]?.protocol_fallback
    const routeASummary = summarizeRouteA(runs.map((r) => r.route_a))
    const baseline =
      args.baseline && existsSync(args.baseline)
        ? JSON.parse(readFileSync(args.baseline, 'utf8'))
        : null
    const report = {
      schema: 'agent-studio/recovery-bench-v063@1',
      measured_at: new Date().toISOString(),
      commit: args.commit,
      host: {
        hostname: hostname(),
        platform: platform(),
        arch: arch(),
        cpu: cpus()[0]?.model ?? 'unknown',
        cores: cpus().length,
        total_mem_bytes: totalmem(),
        node: process.version,
        cpu_load_pct: hostCpuLoadPct,
      },
      config: {
        total: args.total,
        same_cwd: args.sameCwd,
        busy: args.busy,
        control_unbound: args.controlUnbound,
        control_conflict: args.controlConflict,
        runs: args.runs,
      },
      summary: {
        route_a: routeASummary,
        route_b1: b1Run,
        protocol_fallback: fallbackRun,
      },
      vs_baseline: compareWithBaseline(routeASummary, baseline),
      runs,
    }
    if (args.out) {
      writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`)
      console.log(`Wrote ${args.out}`)
    } else {
      console.log(JSON.stringify(report.summary, null, 2))
    }
  } finally {
    releaseBenchLock(lock)
  }
}

const readHostCpuLoadPct = async () => {
  if (process.platform !== 'win32') return null
  try {
    const res = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        '(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
      ],
      { encoding: 'utf8', windowsHide: true }
    )
    return round(Number(res.stdout?.trim()), 1)
  } catch {
    return null
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
