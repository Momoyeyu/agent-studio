import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeRmSync } from './safe-rm.mjs'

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
    claudeConfig: join(home, '.claude-sandbox'),
    project: join(root, 'project'),
    sharedCwd: join(root, 'project', 'shared'),
    controlCwd: join(root, 'project', 'control'),
    logs: join(root, 'logs'),
    eventsFile: join(root, 'logs', 'events.jsonl'),
    tmp: join(root, 'tmp'),
    appData: join(root, 'appdata'),
    localAppData: join(root, 'localappdata'),
    bin: join(root, 'bin'),
  }
  for (const [key, dir] of Object.entries(dirs)) {
    if (!key.endsWith('File') && key !== 'db') mkdirSync(dir, { recursive: true })
  }
  for (let i = 0; i < 5; i += 1) mkdirSync(join(dirs.project, `team-${i}`), { recursive: true })
  // Launch through a direct executable on PATH (POSIX script / Windows .cmd) so the preset
  // matches real `claude` / `claude.cmd` rather than an interpreter invocation (`node ...`).
  const isWin = process.platform === 'win32'
  const shim = join(dirs.bin, isWin ? 'bench-recovery-cli.cmd' : 'bench-recovery-cli')
  writeFileSync(
    shim,
    isWin
      ? `@echo off\r\n"${process.execPath}" "${RECOVERY_CLI}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${RECOVERY_CLI}" "$@"\n`
  )
  if (!isWin) chmodSync(shim, 0o755)
  return dirs
}

export const cleanupSandbox = (sandbox) => {
  try {
    safeRmSync(sandbox.root)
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

  async connectWs(subscribeNodeId = null) {
    const wsUrl = `${this.url.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}&subscribe=${encodeURIComponent(subscribeNodeId ?? '__none__')}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    this.firstWsMessageAt = null
    ws.addEventListener(
      'message',
      () => {
        if (this.firstWsMessageAt === null) this.firstWsMessageAt = performance.now()
      },
      { once: true }
    )
    await new Promise((resolveOpen, rejectOpen) => {
      const cleanup = () => {
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
      }
      const onOpen = () => {
        cleanup()
        resolveOpen()
      }
      const onError = () => {
        cleanup()
        rejectOpen(new Error('WebSocket connection failed'))
      }
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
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
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    } catch {}
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {}
  try {
    process.kill(child.pid, 'SIGKILL')
  } catch {}
}

export const startKernel = async (sandbox, { autoRestore = true, extraEnv = {} } = {}) => {
  if (!existsSync(KERNEL_ENTRY)) {
    throw new Error(`Kernel bundle missing at ${KERNEL_ENTRY}; run pnpm build first`)
  }
  const masterToken = randomBytes(24).toString('hex')
  const env = buildSandboxEnv(sandbox, {
    AGENT_STUDIO_MASTER_TOKEN: masterToken,
    ...(autoRestore ? {} : { AGENT_STUDIO_NO_RESTORE: '1' }),
    ...extraEnv,
  })
  const args = [KERNEL_ENTRY]
  const spawnAt = performance.now()
  const wallSpawnAt = Date.now()
  const child = spawn(process.execPath, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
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
  const client = new KernelClient(readyInfo.url, readyInfo.token ?? masterToken)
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

const applyControlSessionStates = (sandbox, { unboundNodes, conflictNodes, seededSessions }) => {
  if (unboundNodes.length === 0 && conflictNodes.length === 0) return
  const sharedConflictId = conflictNodes[0] ? seededSessions[conflictNodes[0].name] : null
  const db = new DatabaseSync(sandbox.db)
  try {
    const setNodeSession = db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?')
    const setEntrySession = db.prepare(
      'UPDATE recovery_entries SET session_id = ? WHERE node_id = ?'
    )
    for (const node of unboundNodes) {
      setNodeSession.run(null, node.id)
      setEntrySession.run(null, node.id)
    }
    if (sharedConflictId) {
      for (const node of conflictNodes) {
        setNodeSession.run(sharedConflictId, node.id)
        setEntrySession.run(sharedConflictId, node.id)
      }
    }
  } finally {
    db.close()
  }
}

const recruitAndStartWorkers = async (client, task, root, workerSpecs) => {
  const workers = []
  for (let i = 0; i < workerSpecs.length; i += 8) {
    const created = await Promise.all(
      workerSpecs.slice(i, i + 8).map((spec) =>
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
  for (let i = 0; i < workers.length; i += 10) {
    await Promise.all(
      workers
        .slice(i, i + 10)
        .map((n) => client.rpc('node.start', { task_id: task.id, target: n.id }))
    )
  }
  return workers
}

export const seedWorkspace = async (
  sandbox,
  { total, sameCwd, busy, controlUnbound = 0, controlConflict = 0 }
) => {
  const seedStart = performance.now()
  const handle = await startKernel(sandbox, { autoRestore: false })
  const grandTotal = total + controlUnbound + controlConflict
  let unboundNodes = []
  let conflictNodes = []
  try {
    const { client } = handle
    await client.rpc('preset.upsert', {
      id: 'bench-recovery-cli',
      base_preset_id: 'claude',
      display_name: 'Recovery Bench CLI',
      command: 'bench-recovery-cli',
      args: [],
      env: {
        PATH: sandbox.bin,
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
    const workerSpecs = [
      ...Array.from({ length: total - 1 }, (_, i) => ({
        name: `worker-${String(i + 1).padStart(2, '0')}`,
        cwd: nodeCwdFor(sandbox, i, sameCwd),
      })),
      ...Array.from({ length: controlUnbound }, (_, i) => ({
        name: `ctrl-unbound-${i}`,
        cwd: sandbox.controlCwd,
      })),
      ...Array.from({ length: controlConflict }, (_, i) => ({
        name: `ctrl-conflict-${i}`,
        cwd: sandbox.controlCwd,
      })),
    ]
    const allNodes = [root, ...(await recruitAndStartWorkers(client, task, root, workerSpecs))]
    await waitFor(
      () =>
        readEventsSince(sandbox, 0).events.filter((e) => e.event === 'ready').length >= grandTotal,
      30000,
      50,
      `${grandTotal} seeded CLIs ready`
    )
    await waitFor(
      async () => {
        const snap = await client.rpc('snapshot')
        return (snap.nodes ?? []).filter((n) => n.session_id).length >= grandTotal
      },
      15000,
      100,
      'all seeded session_ids bound'
    )

    const mainNodes = allNodes.filter((n) => n.cwd !== sandbox.controlCwd)
    conflictNodes = allNodes.filter((n) => n.name.startsWith('ctrl-conflict-'))
    unboundNodes = allNodes.filter((n) => n.name.startsWith('ctrl-unbound-'))
    const nonShared = mainNodes.filter((n) => n.cwd !== sandbox.sharedCwd)
    const busyNodes = [...nonShared.slice(0, busy), ...conflictNodes]
    for (const node of busyNodes) {
      await client.rpc('terminal.input', { node_id: node.id, data: 'BUSY\r' })
    }
    await sleep(400)
    const beforeShutdown = await client.rpc('snapshot')
    const seededSessions = Object.fromEntries(
      (beforeShutdown.nodes ?? allNodes).map((n) => [n.name, n.session_id])
    )
    await stopKernel(handle)
    applyControlSessionStates(sandbox, { unboundNodes, conflictNodes, seededSessions })
    return {
      taskId: task.id,
      rootId: root.id,
      nodes: allNodes.map((n) => ({ id: n.id, name: n.name, cwd: n.cwd })),
      mainNames: mainNodes.map((n) => n.name),
      sharedNames: mainNodes.filter((n) => n.cwd === sandbox.sharedCwd).map((n) => n.name),
      controlNames: [...unboundNodes, ...conflictNodes].map((n) => n.name),
      unboundNames: unboundNodes.map((n) => n.name),
      conflictNames: conflictNodes.map((n) => n.name),
      busyNames: busyNodes.map((n) => n.name),
      seededSessions,
      seedMs: round(performance.now() - seedStart),
    }
  } finally {
    await stopKernel(handle)
  }
}

const createEventAccumulator = (seeded) => {
  const mainNames = new Set(seeded.mainNames)
  return {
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
          if (mainNames.has(ev.name) && ev.resume_id === seeded.seededSessions[ev.name]) {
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
  }
}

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

const collectPostRecoverySessions = async (client, seeded) => {
  const readSessions = async () => {
    const snap = await client.rpc('snapshot').catch(() => null)
    const map = Object.fromEntries((snap?.nodes ?? []).map((n) => [n.name, n.session_id]))
    return { map, ids: seeded.controlNames.map((name) => map[name]).filter(Boolean) }
  }
  let post = await readSessions()
  if (seeded.conflictNames.length > 1) {
    await waitFor(
      async () => {
        post = await readSessions()
        return new Set(post.ids).size === seeded.controlNames.length
      },
      10000,
      100,
      'control sessions disambiguated'
    ).catch(() => {})
  }
  return post
}

const sortedTimes = (names, timeMap) =>
  (names ? names.map((name) => timeMap.get(name)) : [...timeMap.values()])
    .filter((v) => typeof v === 'number')
    .sort((a, b) => a - b)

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
    const post = await collectPostRecoverySessions(handle.client, seeded)
    const postSessions = post.map
    const spawnTimes = sortedTimes(null, acc.spawnAtByName)
    const readyTimes = sortedTimes(null, acc.readyAtByName)
    const mainSpawnTimes = sortedTimes(seeded.mainNames, acc.spawnAtByName)
    const mainReadyTimes = sortedTimes(seeded.mainNames, acc.readyAtByName)
    const missingNodes = seeded.nodes
      .filter((n) => !acc.spawnAtByName.has(n.name))
      .map((n) => n.name)
    const toRelMs = (epochMs) =>
      typeof epochMs === 'number' ? round(epochMs - handle.wallSpawnAt) : null

    return {
      kernel_bootstrap_ms: round(handle.readyAt - handle.spawnAt),
      nodes_total: total,
      nodes_main: seeded.mainNames.length,
      nodes_spawned: acc.spawnAtByName.size,
      nodes_cli_ready: acc.readyAtByName.size,
      resumed_count: acc.resumedCount,
      resume_args_matched: acc.resumeArgsMatched,
      continued_count: acc.continuedCount,
      missing_nodes: missingNodes,
      first_pty_spawn_ms: toRelMs(spawnTimes[0]),
      last_pty_spawn_ms: toRelMs(
        mainSpawnTimes[mainSpawnTimes.length - 1] ?? spawnTimes[spawnTimes.length - 1]
      ),
      last_pty_spawn_including_control_ms: toRelMs(spawnTimes[spawnTimes.length - 1]),
      all_cli_ready_ms: toRelMs(
        mainReadyTimes[mainReadyTimes.length - 1] ?? readyTimes[readyTimes.length - 1]
      ),
      all_cli_ready_including_control_ms: toRelMs(readyTimes[readyTimes.length - 1]),
      recovery_phase: recoveryStatus?.phase ?? null,
      recovery_continue_targets: recoveryStatus?.continue_targets ?? null,
      recovery_continued: recoveryStatus?.continued ?? null,
      recovery_completed_ms: toRelMs(completedAt),
      same_cwd: summarizeSameCwd(seeded.sharedNames, acc.spawnAtByName, toRelMs),
      control: {
        ...summarizeSameCwd(seeded.controlNames, acc.spawnAtByName, toRelMs),
        unbound: seeded.unboundNames.length,
        conflict: seeded.conflictNames.length,
        distinct_sessions_after: new Set(post.ids).size,
        sessions_disambiguated:
          seeded.controlNames.length === 0 || new Set(post.ids).size === seeded.controlNames.length,
      },
      sessions_preserved: seeded.nodes.every((n) => Boolean(postSessions[n.name])),
    }
  } finally {
    await stopKernel(handle)
  }
}

export const measureDaemonReattach = async () => ({
  supported: false,
  reason: 'daemon mode removed',
})

export const measureProtocolMismatchFallback = async () => ({
  supported: false,
  reason: 'daemon mode removed',
})
