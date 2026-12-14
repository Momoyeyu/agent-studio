import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const KERNEL_ENTRY = join(REPO_ROOT, 'out', 'main', 'kernel', 'index.js')
const RECOVERY_CLI = join(REPO_ROOT, 'tests', 'fixtures', 'recovery-cli.mjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const round = (value, digits = 2) =>
  typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(digits)) : null

export const waitFor = async (fn, timeoutMs = 30000, intervalMs = 50, describe = 'condition') => {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await sleep(intervalMs)
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${describe}${lastError ? `: ${lastError.message}` : ''}`
  )
}

export const createSandbox = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'as-bench-v063-')))
  if (!root.includes('as-bench-v063-')) throw new Error(`Unexpected sandbox path: ${root}`)
  const home = join(root, 'home')
  const studioHome = join(home, '.agent-studio')
  const dirs = {
    root,
    home,
    studioHome,
    db: join(studioHome, 'studio.db'),
    daemonFile: join(studioHome, 'kernel-daemon.json'),
    claudeConfig: join(home, '.claude-sandbox'),
    project: join(root, 'project'),
    sharedCwd: join(root, 'project', 'shared'),
    logs: join(root, 'logs'),
    eventsFile: join(root, 'logs', 'events.jsonl'),
    tmp: join(root, 'tmp'),
    appData: join(root, 'appdata'),
    localAppData: join(root, 'localappdata'),
  }
  for (const [key, dir] of Object.entries(dirs)) {
    if (!key.endsWith('File') && key !== 'db') mkdirSync(dir, { recursive: true })
  }
  for (let i = 0; i < 5; i += 1) mkdirSync(join(dirs.project, `team-${i}`), { recursive: true })
  return dirs
}

export const cleanupSandbox = (sandbox) => {
  try {
    rmSync(sandbox.root, { recursive: true, force: true })
  } catch {}
}

const buildSandboxEnv = (sandbox, extra = {}) => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('AGENT_STUDIO_') ||
      key.startsWith('CLAUDE_') ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'ELECTRON_RENDERER_URL'
    ) {
      delete env[key]
    }
  }
  return {
    ...env,
    HOME: sandbox.home,
    USERPROFILE: sandbox.home,
    APPDATA: sandbox.appData,
    LOCALAPPDATA: sandbox.localAppData,
    TMPDIR: sandbox.tmp,
    TEMP: sandbox.tmp,
    TMP: sandbox.tmp,
    CLAUDE_CONFIG_DIR: sandbox.claudeConfig,
    AGENT_STUDIO_HOME: sandbox.studioHome,
    AGENT_STUDIO_DB: sandbox.db,
    ...extra,
  }
}

export class KernelClient {
  constructor(url, token) {
    this.url = url
    this.token = token
    this.ws = null
  }

  async rpc(method, body = {}) {
    const res = await fetch(`${this.url}/rpc/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
    })
    const payload = await res.json().catch(() => ({}))
    if (!res.ok || !payload.ok) {
      throw new Error(payload.error ?? `RPC ${method} failed (${res.status})`)
    }
    return payload.data
  }

  async healthz() {
    const res = await fetch(`${this.url}/healthz`)
    return res.json()
  }

  async connectWs(subscribeNodeId = null) {
    const wsUrl = `${this.url.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}&subscribe=${encodeURIComponent(subscribeNodeId ?? '__none__')}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    await new Promise((resolveOpen, rejectOpen) => {
      ws.once('open', resolveOpen)
      ws.once('error', rejectOpen)
    })
  }

  close() {
    try {
      this.ws?.close()
    } catch {}
    this.ws = null
  }
}

export const killProcessTree = (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {}
}

export const startKernel = async (
  sandbox,
  { daemon = false, autoRestore = true, extraEnv = {} } = {}
) => {
  if (!existsSync(KERNEL_ENTRY)) {
    throw new Error(`Kernel bundle missing at ${KERNEL_ENTRY}; run pnpm build first`)
  }
  const env = buildSandboxEnv(sandbox, {
    ...(autoRestore ? {} : { AGENT_STUDIO_NO_RESTORE: '1' }),
    ...(daemon ? { AGENT_STUDIO_DAEMON: '1' } : {}),
    ...extraEnv,
  })
  const args = [KERNEL_ENTRY, ...(daemon ? ['--daemon'] : [])]
  const spawnAt = performance.now()
  const wallSpawnAt = Date.now()
  const child = spawn(process.execPath, args, {
    env,
    stdio: [daemon ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32' && !daemon,
    windowsHide: true,
  })
  let stderrTail = ''
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000)
  })
  const readyInfo = await new Promise((resolveReady, rejectReady) => {
    let buf = ''
    const timer = setTimeout(() => {
      rejectReady(new Error(`Kernel bootstrap timeout\n${stderrTail}`))
    }, 25000)
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const line = buf.split('\n').find((l) => l.includes('studio-kernel-ready'))
      if (!line) return
      clearTimeout(timer)
      try {
        resolveReady(JSON.parse(line))
      } catch (err) {
        rejectReady(err)
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      rejectReady(new Error(`Kernel exited early (${code})\n${stderrTail}`))
    })
  })
  const readyAt = performance.now()
  const client = new KernelClient(readyInfo.url, readyInfo.token)
  return { child, client, spawnAt, wallSpawnAt, readyAt, stderr: () => stderrTail }
}

export const stopKernel = async (handle, timeoutMs = 15000) => {
  if (!handle || handle.child.exitCode !== null || handle.child.signalCode !== null) return
  handle.client.close()
  try {
    await Promise.race([handle.client.rpc('shutdown').catch(() => {}), sleep(5000)])
  } catch {}
  await waitFor(
    () => handle.child.exitCode !== null || handle.child.signalCode !== null,
    timeoutMs,
    50,
    'kernel exit'
  ).catch(() => killProcessTree(handle.child))
}

export const readEventsSince = (sandbox, offset = 0) => {
  if (!existsSync(sandbox.eventsFile)) return { events: [], offset }
  const text = readFileSync(sandbox.eventsFile, 'utf8')
  const lines = text.split('\n').filter(Boolean)
  const events = []
  for (let i = offset; i < lines.length; i += 1) {
    try {
      events.push(JSON.parse(lines[i]))
    } catch {}
  }
  return { events, offset: lines.length }
}

export const resetEventsLog = (sandbox) => {
  writeFileSync(sandbox.eventsFile, '', 'utf8')
}

const nodeCwdFor = (sandbox, index, sameCwd) => {
  if (index < sameCwd) return sandbox.sharedCwd
  return join(sandbox.project, `team-${(index - sameCwd) % 5}`)
}

export const seedWorkspace = async (sandbox, { total, sameCwd, busy }) => {
  const seedStart = performance.now()
  const handle = await startKernel(sandbox, { autoRestore: false })
  try {
    const { client } = handle
    await client.rpc('preset.upsert', {
      id: 'bench-recovery-cli',
      base_preset_id: 'claude',
      display_name: 'Recovery Bench CLI',
      command: process.execPath,
      args: [RECOVERY_CLI],
      env: {
        CLAUDE_CONFIG_DIR: sandbox.claudeConfig,
        FAKE_RECOVERY_LOG_DIR: sandbox.logs,
      },
    })
    const project = await client.rpc('project.create', {
      name: 'bench-recovery',
      root_dir: sandbox.project,
    })
    const { task, root } = await client.rpc('task.create', {
      project_id: project.id,
      name: 'recovery-team',
      root_name: 'root',
      preset_id: 'bench-recovery-cli',
    })
    const workerSpecs = Array.from({ length: total - 1 }, (_, i) => ({
      name: `worker-${String(i + 1).padStart(2, '0')}`,
      cwd: nodeCwdFor(sandbox, i, sameCwd),
    }))
    const workers = []
    for (let i = 0; i < workerSpecs.length; i += 8) {
      const batch = workerSpecs.slice(i, i + 8)
      const created = await Promise.all(
        batch.map((spec) =>
          client.rpc('node.recruit', {
            task_id: task.id,
            parent_id: root.id,
            name: spec.name,
            cwd: spec.cwd,
            preset_id: 'bench-recovery-cli',
            start: false,
          })
        )
      )
      workers.push(...created)
    }
    const allNodes = [root, ...workers]
    for (let i = 0; i < workers.length; i += 10) {
      await Promise.all(
        workers
          .slice(i, i + 10)
          .map((n) => client.rpc('node.start', { task_id: task.id, target: n.id }))
      )
    }
    await waitFor(
      () => readEventsSince(sandbox, 0).events.filter((e) => e.event === 'ready').length >= total,
      30000,
      50,
      `${total} seeded CLIs ready`
    )
    await waitFor(
      async () => {
        const snap = await client.rpc('snapshot')
        return (snap.nodes ?? []).filter((n) => n.session_id).length >= total
      },
      15000,
      100,
      'all seeded session_ids bound'
    )

    const nonShared = allNodes.filter((n) => n.cwd !== sandbox.sharedCwd)
    const busyNodes = nonShared.slice(0, busy)
    for (const node of busyNodes) {
      await client.rpc('terminal.input', { node_id: node.id, data: 'BUSY\r' })
    }
    await sleep(400)
    const beforeShutdown = await client.rpc('snapshot')
    const seededSessions = Object.fromEntries(
      (beforeShutdown.nodes ?? allNodes).map((n) => [n.name, n.session_id])
    )
    await stopKernel(handle)
    return {
      taskId: task.id,
      rootId: root.id,
      nodes: allNodes.map((n) => ({ id: n.id, name: n.name, cwd: n.cwd })),
      sharedNames: allNodes.filter((n) => n.cwd === sandbox.sharedCwd).map((n) => n.name),
      busyNames: busyNodes.map((n) => n.name),
      seededSessions,
      seedMs: round(performance.now() - seedStart),
    }
  } finally {
    await stopKernel(handle)
  }
}

const createEventAccumulator = (seeded) => ({
  offset: 0,
  spawnAtByName: new Map(),
  readyAtByName: new Map(),
  continuedCount: 0,
  resumedCount: 0,
  resumeArgsMatched: 0,
  ingest(events) {
    for (const ev of events) {
      if (ev.event === 'spawn') {
        if (!this.spawnAtByName.has(ev.name)) this.spawnAtByName.set(ev.name, ev.at)
        if (ev.resume_id) this.resumedCount += 1
        if (ev.resume_id && ev.resume_id === seeded.seededSessions[ev.name]) {
          this.resumeArgsMatched += 1
        }
      } else if (ev.event === 'ready') {
        if (!this.readyAtByName.has(ev.name)) this.readyAtByName.set(ev.name, ev.at)
      } else if (ev.event === 'continue') {
        this.continuedCount += 1
      }
    }
  },
  drain(sandbox) {
    const chunk = readEventsSince(sandbox, this.offset)
    this.offset = chunk.offset
    this.ingest(chunk.events)
  },
})

const summarizeSameCwd = (sharedNames, spawnAtByName, toRelMs) => {
  const spawns = sharedNames
    .map((name) => spawnAtByName.get(name))
    .filter((v) => typeof v === 'number')
    .sort((a, b) => a - b)
  const steps = spawns.slice(1).map((t, i) => t - spawns[i])
  const meanStep = steps.length > 0 ? round(steps.reduce((a, b) => a + b, 0) / steps.length) : null
  return {
    nodes: sharedNames.length,
    spawned: spawns.length,
    first_spawn_ms: toRelMs(spawns[0]),
    last_spawn_ms: toRelMs(spawns[spawns.length - 1]),
    span_ms: spawns.length >= 2 ? round(spawns[spawns.length - 1] - spawns[0]) : null,
    mean_step_ms: meanStep,
    projected_30_same_cwd_ms: meanStep === null ? null : round(meanStep * 29),
  }
}

export const measureColdRecovery = async (
  sandbox,
  seeded,
  { timeoutMs = 420000, label = 'route-a' } = {}
) => {
  resetEventsLog(sandbox)
  const total = seeded.nodes.length
  const handle = await startKernel(sandbox, { autoRestore: true })
  const acc = createEventAccumulator(seeded)
  let completedAt = null
  let lastProgressLog = 0
  const startedWall = Date.now()
  try {
    while (Date.now() - startedWall < timeoutMs) {
      acc.drain(sandbox)
      if (
        completedAt === null &&
        (acc.spawnAtByName.size >= total ||
          (acc.spawnAtByName.size > 0 && acc.spawnAtByName.size % 5 === 0))
      ) {
        const status = await handle.client.rpc('recovery.status').catch(() => null)
        if (status && (status.phase === 'completed' || status.phase === 'cancelled')) {
          completedAt = Date.now()
        }
      }
      if (acc.readyAtByName.size >= total && completedAt !== null) break
      if (Date.now() - lastProgressLog >= 15000) {
        lastProgressLog = Date.now()
        console.log(
          `  [${label}] +${((Date.now() - startedWall) / 1000).toFixed(1)}s spawned=${acc.spawnAtByName.size}/${total} ready=${acc.readyAtByName.size}/${total}`
        )
      }
      await sleep(60)
    }
    acc.drain(sandbox)
    const recoveryStatus = await handle.client.rpc('recovery.status').catch(() => null)
    const snap = await handle.client.rpc('snapshot').catch(() => null)
    const postSessions = Object.fromEntries((snap?.nodes ?? []).map((n) => [n.name, n.session_id]))
    const spawnTimes = [...acc.spawnAtByName.values()].sort((a, b) => a - b)
    const readyTimes = [...acc.readyAtByName.values()].sort((a, b) => a - b)
    const missingNodes = seeded.nodes
      .filter((n) => !acc.spawnAtByName.has(n.name))
      .map((n) => n.name)
    const toRelMs = (epochMs) =>
      typeof epochMs === 'number' ? round(epochMs - handle.wallSpawnAt) : null

    return {
      kernel_bootstrap_ms: round(handle.readyAt - handle.spawnAt),
      nodes_total: total,
      nodes_spawned: acc.spawnAtByName.size,
      nodes_cli_ready: acc.readyAtByName.size,
      resumed_count: acc.resumedCount,
      resume_args_matched: acc.resumeArgsMatched,
      continued_count: acc.continuedCount,
      missing_nodes: missingNodes,
      first_pty_spawn_ms: toRelMs(spawnTimes[0]),
      last_pty_spawn_ms: toRelMs(spawnTimes[spawnTimes.length - 1]),
      all_cli_ready_ms: toRelMs(readyTimes[readyTimes.length - 1]),
      recovery_phase: recoveryStatus?.phase ?? null,
      recovery_continue_targets: recoveryStatus?.continue_targets ?? null,
      recovery_continued: recoveryStatus?.continued ?? null,
      recovery_completed_ms: toRelMs(completedAt),
      same_cwd: summarizeSameCwd(seeded.sharedNames, acc.spawnAtByName, toRelMs),
      sessions_preserved: seeded.nodes.every((n) => Boolean(postSessions[n.name])),
    }
  } finally {
    await stopKernel(handle)
  }
}

export const measureDaemonReattach = async (sandbox, seeded) => {
  resetEventsLog(sandbox)
  const handle = await startKernel(sandbox, { daemon: true, autoRestore: false })
  try {
    const hasDaemonFile = await waitFor(() => existsSync(sandbox.daemonFile), 2500, 50).catch(
      () => false
    )
    const status = await handle.client.rpc('daemon.status').catch(() => null)
    if (!hasDaemonFile && !status) {
      return { supported: false, reason: 'daemon mode / daemon.status not present in this build' }
    }
    await handle.client.connectWs(seeded.rootId)
    await Promise.all(
      seeded.nodes.map((n) =>
        handle.client.rpc('node.start', { task_id: seeded.taskId, target: n.id })
      )
    )
    await waitFor(
      () =>
        readEventsSince(sandbox, 0).events.filter((e) => e.event === 'ready').length >=
        seeded.nodes.length,
      60000,
      50,
      'daemon nodes ready'
    )
    const before = readEventsSince(sandbox, 0).events
    const pidsBefore = new Set(before.filter((e) => e.event === 'spawn').map((e) => e.pid))
    await handle.client.rpc('daemon.detach')
    handle.client.close()

    const reattachStart = performance.now()
    const reg = JSON.parse(readFileSync(sandbox.daemonFile, 'utf8'))
    const reattached = new KernelClient(reg.url, reg.token)
    const health = await reattached.healthz()
    const attached = await reattached.rpc('daemon.attach')
    await reattached.connectWs(seeded.rootId)
    const snap = await reattached.rpc('snapshot')
    const history = await reattached.rpc('terminal.history', { node_id: seeded.rootId })
    const reattachMs = performance.now() - reattachStart
    const allEvents = readEventsSince(sandbox, 0).events
    const spawnsAfterDetach = allEvents
      .filter((e) => e.event === 'spawn')
      .filter((e) => !pidsBefore.has(e.pid))
    const continues = allEvents.filter((e) => e.event === 'continue')

    return {
      supported: true,
      protocol_version: health?.protocol_version ?? reg.protocol_version ?? null,
      attached: attached?.attached ?? null,
      active_agents: attached?.active_agents ?? snap?.daemon?.active_agents ?? null,
      reattach_to_snapshot_and_history_ms: round(reattachMs),
      history_chars: typeof history === 'string' ? history.length : JSON.stringify(history).length,
      pty_respawns: spawnsAfterDetach.length,
      resume_or_continue_calls: continues.length,
      nodes_in_snapshot: (snap?.nodes ?? []).length,
    }
  } finally {
    await stopKernel(handle)
  }
}

export const measureProtocolMismatchFallback = async (sandbox, seeded) => {
  const probe = await startKernel(sandbox, { daemon: true, autoRestore: false })
  const supported = await probe.client
    .rpc('daemon.status')
    .then(() => true)
    .catch(() => false)
  await stopKernel(probe)
  if (!supported) {
    return { supported: false, reason: 'daemon mode / daemon.status not present in this build' }
  }
  resetEventsLog(sandbox)
  const oldDaemon = await startKernel(sandbox, { daemon: true, autoRestore: false })
  const shutdownStart = performance.now()
  await stopKernel(oldDaemon, 15000)
  const oldExitMs = performance.now() - shutdownStart
  const cold = await measureColdRecovery(sandbox, seeded, { label: 'protocol-fallback' })
  return {
    supported: true,
    old_daemon_graceful_exit_ms: round(oldExitMs),
    daemon_file_cleaned: !existsSync(sandbox.daemonFile),
    fallback_cold_recovery: cold,
  }
}
