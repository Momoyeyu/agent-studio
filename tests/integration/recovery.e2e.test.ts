import { type ChildProcess, spawn } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { StudioDb } from '../../src/kernel/db.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { AgentNode, Project, RecoveryStatus, Task } from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const fakeClaudePath = resolve(import.meta.dirname, '../fixtures/fake-claude-cli.mjs')
const kernelEntry = resolve(import.meta.dirname, '../../src/kernel/index.ts')

const tempDirs: string[] = []
const kernels: Kernel[] = []
const childProcesses: ChildProcess[] = []
const sockets: WebSocket[] = []
const tcpServers: Server[] = []
const trackedPids = new Set<number>()
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25
) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error('Timed out waiting for condition')
}

const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const registerPresets = (kernel: Kernel, stateDir: string) => {
  const upsert = (id: string, env: Record<string, string>) =>
    kernel.service.upsertPreset({
      id,
      display_name: id,
      command: process.execPath,
      args: [fixturePath],
      env,
    })
  upsert('rec-busy', {
    FAKE_CLI_MODE: 'recovery',
    FAKE_CLI_START_BUSY: '1',
    FAKE_CLI_STATE_DIR: stateDir,
    FAKE_CLI_PID_DIR: stateDir,
  })
  upsert('rec-idle', {
    FAKE_CLI_MODE: 'recovery',
    FAKE_CLI_START_BUSY: '0',
    FAKE_CLI_STATE_DIR: stateDir,
    FAKE_CLI_PID_DIR: stateDir,
  })
  upsert('rec-modal', { FAKE_CLI_MODE: 'question', FAKE_CLI_PID_DIR: stateDir })
  upsert('rec-crash-exit', { FAKE_CLI_MODE: 'ready', FAKE_CLI_START_BUSY: '0' })
  upsert('rec-stream', {
    FAKE_CLI_MODE: 'stream',
    FAKE_CLI_STREAM_INTERVAL_MS: '15',
    FAKE_CLI_STREAM_BYTES: '180',
  })
  kernel.service.upsertPreset({
    id: 'rec-fail',
    display_name: 'rec-fail',
    command: process.execPath,
    args: ['-e', 'process.exit(1)'],
  })
}

const bootKernel = async (
  dbPath: string,
  stateDir: string,
  options: {
    autoRestore?: boolean
    recoveryOptions?: { concurrency?: number; staggerMs?: number; readyTimeoutMs?: number }
  } = {}
): Promise<Kernel> => {
  const kernel = await bootstrapKernel({
    dbPath,
    masterToken: 'rec-e2e-master-token',
    autoRestore: options.autoRestore ?? true,
    initialViewportWaitMs: 0,
    recoveryOptions: options.recoveryOptions ?? {
      concurrency: 3,
      staggerMs: 20,
      readyTimeoutMs: 8000,
    },
  })
  kernels.push(kernel)
  registerPresets(kernel, stateDir)
  return kernel
}

const shutdownKernel = async (kernel: Kernel) => {
  await kernel.shutdown()
  const idx = kernels.indexOf(kernel)
  if (idx >= 0) kernels.splice(idx, 1)
}

const queryPid = async (stateDir: string, nodeId: string): Promise<number> => {
  const pidFile = join(stateDir, `${nodeId}.pid`)
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0)
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  trackedPids.add(pid)
  return pid
}

const countContinues = (kernel: Kernel, nodeId: string, name: string): number => {
  const history = kernel.pty.getHistory(kernel.db.getNode(nodeId)!)
  return [...history.matchAll(new RegExp(`CONTINUE\\[${name}\\] (\\d+)`, 'g'))].length
}

const reserveClosedPort = async (): Promise<number> => {
  const server = createServer((s) => s.end())
  const port = await new Promise<number>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr && typeof addr !== 'string') resolveListen(addr.port)
      else rejectListen(new Error('Expected TCP port'))
    })
  })
  await new Promise<void>((r) => server.close(() => r()))
  return port
}

const listenTcp = async (): Promise<{ server: Server; port: number }> => {
  const server = createServer((s) => s.end())
  const port = await new Promise<number>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (addr && typeof addr !== 'string') resolveListen(addr.port)
      else rejectListen(new Error('Expected TCP port'))
    })
  })
  tcpServers.push(server)
  return { server, port }
}

const waitRecoveryFinished = async (kernel: Kernel, timeoutMs = 12000): Promise<RecoveryStatus> => {
  await waitFor(() => {
    const phase = kernel.recovery.getStatus().phase
    return phase === 'completed' || phase === 'cancelled'
  }, timeoutMs)
  return kernel.recovery.getStatus()
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate()
    } catch {
      // Already closed.
    }
  }
  for (const kernel of kernels.splice(0)) {
    await kernel.shutdown()
  }
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
        else process.kill(pid, 'SIGKILL')
      } catch {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already reaped.
        }
      }
    }
  }
  trackedPids.clear()
  for (const server of tcpServers.splice(0)) {
    if (server.listening) await new Promise<void>((r) => server.close(() => r()))
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Recovery + graceful shutdown + 30-PTY streaming real PTY integration', () => {
  it('graceful shutdown snapshots 5 node archetypes, leaves 0 orphan processes and clean WAL, then auto-restores with precise continue', async () => {
    const home = makeDir('studio-rec1-home-')
    const rootDir = makeDir('studio-rec1-root-')
    const stateDir = makeDir('studio-rec1-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, stateDir, { autoRestore: false })
    const project = k1.service.createProject({ name: 'rec1', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'five-archetypes',
      preset_id: 'rec-idle',
    })
    await waitFor(() => k1.pty.peek(root, 20).includes('FAKE READY'))
    await k1.pty.stop(root.id)

    const busyWithSession = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'busy-with-session',
      preset_id: 'rec-busy',
    })
    const idleWithSession = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'idle-with-session',
      preset_id: 'rec-idle',
    })
    const stopped = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'stopped',
      preset_id: 'rec-idle',
      start: false,
    })
    const interactionModal = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'interaction-modal',
      preset_id: 'rec-modal',
    })
    const busyNoSession = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'busy-no-session',
      preset_id: 'rec-busy',
    })

    await k1.service.setNodeSession(task.id, busyWithSession.id, 'sess-busy-1')
    await k1.service.setNodeSession(task.id, idleWithSession.id, 'sess-idle-1')
    await k1.service.setNodeSession(task.id, stopped.id, 'sess-stopped-1')
    await k1.service.setNodeSession(task.id, interactionModal.id, 'sess-modal-1')

    await waitFor(() => k1.db.getNode(busyWithSession.id)?.status === 'running')
    await waitFor(() => k1.db.getNode(idleWithSession.id)?.status === 'idle')
    await waitFor(() => k1.service.getInteraction(interactionModal.id) !== null)
    await waitFor(() => k1.db.getNode(busyNoSession.id)?.status === 'running')

    k1.pty.writeInput(idleWithSession.id, 'SPAWN:child\r')
    await waitFor(() => /CHILD_PID (\d+)/.test(k1.pty.peek(idleWithSession, 30)))
    const grandchildPid = Number(
      /CHILD_PID (\d+)/.exec(k1.pty.peek(idleWithSession, 30))?.[1] ?? '0'
    )
    trackedPids.add(grandchildPid)

    const livePids = [
      await queryPid(stateDir, busyWithSession.id),
      await queryPid(stateDir, idleWithSession.id),
      await queryPid(stateDir, interactionModal.id),
      await queryPid(stateDir, busyNoSession.id),
    ]
    // Wait past one log/screen tick so modal & busy states are evaluated before snapshot.
    await sleep(450)

    const snapshot = k1.pty.captureShutdownRecoverySnapshot()
    const snapById = new Map(snapshot.map((e) => [e.node_id, e]))
    expect(snapById.get(busyWithSession.id)).toMatchObject({
      source: 'shutdown',
      needs_continue: true,
      had_interaction: false,
    })
    expect(snapById.get(idleWithSession.id)?.needs_continue).toBe(false)
    expect(snapById.get(stopped.id)).toBeUndefined()
    expect(snapById.get(interactionModal.id)).toMatchObject({
      needs_continue: false,
      had_interaction: true,
    })
    expect(snapById.get(busyNoSession.id)?.needs_continue).toBe(false)

    await shutdownKernel(k1)

    await waitFor(() => [...livePids, grandchildPid].every((pid) => !isPidAlive(pid)), 5000)
    for (const pid of [...livePids, grandchildPid]) {
      expect(isPidAlive(pid), `pid ${pid} should be reaped after graceful shutdown`).toBe(false)
    }
    const walPath = `${dbPath}-wal`
    expect(!existsSync(walPath) || statSync(walPath).size === 0).toBe(true)

    const k2 = await bootKernel(dbPath, stateDir, { autoRestore: true })
    const status = await waitRecoveryFinished(k2)

    expect(status.source).toBe('shutdown')
    expect(status.phase).toBe('completed')
    expect(status.failed).toBe(0)
    expect(k2.db.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })

    await waitFor(() => countContinues(k2, busyWithSession.id, 'busy-with-session') >= 1)
    await sleep(300)

    expect(k2.pty.isLive(busyWithSession.id)).toBe(true)
    expect(countContinues(k2, busyWithSession.id, 'busy-with-session')).toBe(1)
    expect(k2.db.getRecoveryEntry(busyWithSession.id)).toMatchObject({ state: 'continued' })
    expect(k2.db.getRecoveryEntry(busyWithSession.id)?.continued_at).not.toBeNull()

    expect(k2.pty.isLive(idleWithSession.id)).toBe(true)
    expect(countContinues(k2, idleWithSession.id, 'idle-with-session')).toBe(0)
    expect(k2.db.getRecoveryEntry(idleWithSession.id)?.state).toBe('restored')

    expect(k2.pty.isLive(stopped.id)).toBe(false)
    expect(k2.db.getNode(stopped.id)?.status).toBe('stopped')
    expect(k2.db.getRecoveryEntry(stopped.id)).toBeUndefined()

    expect(k2.pty.isLive(interactionModal.id)).toBe(true)
    expect(k2.pty.peek(interactionModal, 30)).toContain('? Clarification needed')
    expect(countContinues(k2, interactionModal.id, 'interaction-modal')).toBe(0)
    expect(k2.db.getRecoveryEntry(interactionModal.id)?.state).toBe('restored')

    expect(k2.pty.isLive(busyNoSession.id)).toBe(true)
    expect(countContinues(k2, busyNoSession.id, 'busy-no-session')).toBe(0)
    expect(k2.db.getRecoveryEntry(busyNoSession.id)?.state).toBe('restored')
  }, 30000)

  it('same-cwd multi-task and shared-worktree nodes keep their own session_id across stop_all shutdown and recovery', async () => {
    const home = makeDir('studio-rec-samecwd-home-')
    const rootDir = realpathSync(makeDir('studio-rec-samecwd-root-'))
    const worktreeDir = realpathSync(makeDir('studio-rec-samecwd-wt-'))
    const stateDir = makeDir('studio-rec-samecwd-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'same-cwd.db')

    const k1 = await bootKernel(dbPath, stateDir, { autoRestore: false })
    k1.service.upsertPreset({
      id: 'rec-claude',
      base_preset_id: 'claude',
      display_name: 'rec-claude',
      command: process.execPath,
      args: [fakeClaudePath],
      env: {
        HOME: home,
        FAKE_CLAUDE_SKIP_WRITE: JSON.stringify(['gamma-unbound']),
        FAKE_CLAUDE_EXIT_DELAYS: JSON.stringify({
          'alpha-owner': 10,
          'wt-owner': 10,
          'beta-peer': 250,
          'gamma-unbound': 250,
          'wt-peer': 250,
        }),
      },
    })

    const project = k1.service.createProject({ name: 'same-cwd-p', root_dir: rootDir })
    const { task: t1, root: alpha } = await k1.service.createTask({
      project_id: project.id,
      name: 'task-alpha',
      preset_id: 'rec-claude',
      root_name: 'alpha-owner',
    })
    await waitFor(() => Boolean(k1.db.getNode(alpha.id)?.session_id))

    const { root: beta } = await k1.service.createTask({
      project_id: project.id,
      name: 'task-beta',
      preset_id: 'rec-claude',
      root_name: 'beta-peer',
    })
    await waitFor(() => Boolean(k1.db.getNode(beta.id)?.session_id))

    const gamma = await k1.service.recruit({
      task_id: t1.id,
      parent_id: alpha.id,
      name: 'gamma-unbound',
      preset_id: 'rec-claude',
    })
    const wtOwner = await k1.service.recruit({
      task_id: t1.id,
      parent_id: alpha.id,
      name: 'wt-owner',
      preset_id: 'rec-claude',
      cwd: worktreeDir,
    })
    const wtPeer = await k1.service.recruit({
      task_id: t1.id,
      parent_id: alpha.id,
      name: 'wt-peer',
      preset_id: 'rec-claude',
      cwd: worktreeDir,
    })
    const delta = await k1.service.recruit({
      task_id: t1.id,
      parent_id: alpha.id,
      name: 'delta-stopped',
      preset_id: 'rec-claude',
    })

    const liveNodes = [alpha, beta, gamma, wtOwner, wtPeer, delta]
    await waitFor(() =>
      liveNodes.every((n) => n.id === gamma.id || Boolean(k1.db.getNode(n.id)?.session_id))
    )
    await waitFor(() =>
      liveNodes.every((n) => k1.pty.getHistory(n).includes(`FAKE CLAUDE READY ${n.name}`))
    )
    expect(k1.db.getNode(gamma.id)?.session_id ?? null).toBeNull()

    await k1.pty.stop(delta.id, { graceful: true })
    const deltaSession = k1.db.getNode(delta.id)?.session_id
    expect(deltaSession).toBeTruthy()
    const deltaTranscript = join(
      home,
      '.claude',
      'projects',
      rootDir.replace(/[^a-zA-Z0-9]/g, '-'),
      `${deltaSession}.jsonl`
    )
    // A stopped sibling's transcript updated after peers started must never be adopted during teardown.
    appendFileSync(
      deltaTranscript,
      `${JSON.stringify({ type: 'assistant', cwd: rootDir, sessionId: deltaSession, message: { role: 'assistant', content: 'LATE_FLUSH_DELTA' } })}\n`
    )
    // READY bytes precede the quiet-screen transition. Only beta should be active at shutdown.
    await waitFor(() =>
      [alpha, beta, gamma, wtOwner, wtPeer].every(
        (node) => k1.db.getNode(node.id)?.status === 'idle'
      )
    )
    k1.pty.writeInput(beta.id, 'CHECK_BETA\r')
    await waitFor(() => k1.pty.getHistory(beta).includes('INPUT[CHECK_BETA]'))
    expect(k1.db.getNode(beta.id)?.status).toBe('running')

    const tracked = [alpha, beta, gamma, wtOwner, wtPeer, delta]
    const beforeSessions = new Map(
      tracked.map((n) => [n.name, k1.db.getNode(n.id)?.session_id ?? null])
    )
    const boundSessions = [...beforeSessions.values()].filter((id): id is string => Boolean(id))
    expect(new Set(boundSessions).size).toBe(5)
    expect(beforeSessions.get('gamma-unbound')).toBeNull()
    expect(existsSync(deltaTranscript)).toBe(true)

    const segmentsBefore = (
      k1.db.db.prepare('SELECT COUNT(*) AS count FROM node_session_segments').get() as {
        count: number
      }
    ).count

    await shutdownKernel(k1)

    const offlineDb = new StudioDb(dbPath)
    try {
      const segmentsAfterShutdown = (
        offlineDb.db.prepare('SELECT COUNT(*) AS count FROM node_session_segments').get() as {
          count: number
        }
      ).count
      expect(segmentsAfterShutdown).toBe(segmentsBefore)
      for (const node of tracked) {
        expect(offlineDb.getNode(node.id)?.session_id ?? null, `post-shutdown ${node.name}`).toBe(
          beforeSessions.get(node.name)
        )
      }
    } finally {
      offlineDb.close()
    }

    const k2 = await bootKernel(dbPath, stateDir, { autoRestore: true })
    const status = await waitRecoveryFinished(k2)
    expect(status.failed).toBe(0)
    await waitFor(
      () =>
        k2.pty.isLive(beta.id) && k2.pty.getHistory(beta).includes(`FAKE CLAUDE READY ${beta.name}`)
    )
    for (const node of [alpha, gamma, wtOwner, wtPeer]) {
      expect(k2.pty.isLive(node.id)).toBe(false)
      expect(k2.db.getRecoveryEntry(node.id)).toMatchObject({ state: 'dormant' })
    }
    await sleep(400)

    for (const node of [alpha, beta, gamma, wtOwner, wtPeer]) {
      const expected = beforeSessions.get(node.name)
      expect(k2.db.getNode(node.id)?.session_id ?? null, `post-recovery ${node.name}`).toBe(
        expected
      )
      if (!expected || !k2.pty.isLive(node.id)) continue
      k2.pty.writeInput(node.id, 'RECALL\r')
      await waitFor(() =>
        k2.pty.getHistory(node).includes(`ECHO[${node.name}] SESSION[${expected}] INPUT[RECALL]`)
      )
    }

    // On-demand wake: each dormant node resumes its own session in its own cwd, without
    // borrowing a same-cwd sibling's (beta shares rootDir with alpha; wt-peer shares the worktree).
    const wakeTargets = [
      { node: wtOwner, cwd: worktreeDir },
      { node: alpha, cwd: rootDir },
    ]
    for (const { node, cwd } of wakeTargets) {
      const expected = beforeSessions.get(node.name)
      expect(expected).toBeTruthy()
      await k2.service.startNode(node.task_id, node.id)
      await waitFor(
        () =>
          k2.pty.isLive(node.id) &&
          k2.pty.getHistory(node).includes(`FAKE CLAUDE READY ${node.name} ${expected}`)
      )
      expect((await k2.pty.waitUntilReadyForRecovery(node.id)).ready).toBe(true)
      k2.pty.writeInput(node.id, 'RECALL\r')
      await waitFor(() =>
        k2.pty.getHistory(node).includes(`ECHO[${node.name}] SESSION[${expected}] INPUT[RECALL]`)
      )
      k2.pty.writeInput(node.id, 'WHERE\r')
      await waitFor(() =>
        k2.pty.getHistory(node).includes(`WHERE[${node.name}] SESSION[${expected}] CWD[${cwd}]`)
      )
      expect(k2.db.getNode(node.id)?.session_id).toBe(expected)
    }
    for (const node of tracked) {
      const own = beforeSessions.get(node.name)
      const history = k2.pty.isLive(node.id) ? k2.pty.getHistory(node) : ''
      for (const [otherName, otherSession] of beforeSessions) {
        if (otherName === node.name || !otherSession) continue
        expect(history, `${node.name} must not show ${otherName}'s session`).not.toContain(
          otherSession
        )
      }
      expect(k2.db.getNode(node.id)?.session_id ?? null, `post-wake ${node.name}`).toBe(own)
    }
    for (const node of [gamma, wtPeer]) {
      expect(k2.pty.isLive(node.id)).toBe(false)
      expect(k2.db.getRecoveryEntry(node.id)).toMatchObject({ state: 'dormant' })
    }
    expect(k2.db.getNode(delta.id)?.status).toBe('stopped')
    expect(k2.db.getNode(delta.id)?.session_id).toBe(deltaSession)
  }, 30000)

  it('crash fallback: SIGKILLed kernel + PTYs produce source=crash recovery plan and precise continue', async () => {
    const home = makeDir('studio-rec-crash-home-')
    const rootDir = makeDir('studio-rec-crash-root-')
    const stateDir = makeDir('studio-rec-crash-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'crash.db')
    const token = 'crash-master-token'

    const seedDb = new StudioDb(dbPath)
    const seedUpsert = (id: string, env: Record<string, string>) =>
      seedDb.upsertPreset({
        id,
        display_name: id,
        command: process.execPath,
        args: [fixturePath],
        env,
      })
    seedUpsert('rec-busy', {
      FAKE_CLI_MODE: 'recovery',
      FAKE_CLI_START_BUSY: '1',
      FAKE_CLI_STATE_DIR: stateDir,
      FAKE_CLI_PID_DIR: stateDir,
    })
    seedUpsert('rec-idle', {
      FAKE_CLI_MODE: 'recovery',
      FAKE_CLI_START_BUSY: '0',
      FAKE_CLI_STATE_DIR: stateDir,
      FAKE_CLI_PID_DIR: stateDir,
    })
    seedDb.close()

    const child = spawn(process.execPath, ['--experimental-transform-types', kernelEntry], {
      env: {
        ...process.env,
        AGENT_STUDIO_HOME: home,
        AGENT_STUDIO_DB: dbPath,
        AGENT_STUDIO_MASTER_TOKEN: token,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    childProcesses.push(child)
    let childStderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      childStderr += chunk.toString('utf8')
    })
    const kernelUrl = await new Promise<string>((resolveReady, rejectReady) => {
      let buf = ''
      const timer = setTimeout(
        () => rejectReady(new Error('Kernel subprocess boot timeout')),
        10000
      )
      child.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        const line = buf.split('\n').find((l) => l.includes('studio-kernel-ready'))
        if (line) {
          clearTimeout(timer)
          resolveReady((JSON.parse(line.trim()) as { url: string }).url)
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        rejectReady(new Error(`Kernel subprocess exited early (${code}): ${childStderr}`))
      })
    })

    const rpc = async <T = unknown>(
      method: string,
      body: Record<string, unknown> = {}
    ): Promise<T> => {
      const res = await fetch(`${kernelUrl}/rpc/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      })
      const json = (await res.json()) as { ok: boolean; data?: T; error?: string }
      if (!res.ok || !json.ok) throw new Error(json.error ?? `RPC ${method} failed`)
      return json.data as T
    }

    const project = await rpc<Project>('project.create', { name: 'crash-p', root_dir: rootDir })
    const { task, root } = await rpc<{ task: Task; root: AgentNode }>('task.create', {
      project_id: project.id,
      name: 'crash-task',
      preset_id: 'rec-idle',
    })
    const busy = await rpc<AgentNode>('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'crash-busy',
      preset_id: 'rec-busy',
    })
    const idle = await rpc<AgentNode>('node.recruit', {
      task_id: task.id,
      parent_id: root.id,
      name: 'crash-idle',
      preset_id: 'rec-idle',
    })
    await rpc('node.setSession', { task_id: task.id, target: busy.id, session_id: 'crash-sess-b' })
    await rpc('node.setSession', { task_id: task.id, target: idle.id, session_id: 'crash-sess-i' })

    await waitFor(async () => {
      const nodes = (await rpc<{ nodes: AgentNode[] }>('node.tree', { task_id: task.id })).nodes
      return (
        nodes.find((n) => n.id === busy.id)?.status === 'running' &&
        nodes.find((n) => n.id === idle.id)?.status === 'idle'
      )
    })
    const busyPid = await queryPid(stateDir, busy.id)
    const idlePid = await queryPid(stateDir, idle.id)
    const rootPid = await queryPid(stateDir, root.id)

    // Abrupt crash: SIGKILL kernel first so it cannot run graceful shutdown handlers, then kill PTY groups.
    if (child.pid) {
      child.kill('SIGKILL')
      await new Promise<void>((r) => child.once('exit', () => r()))
    }
    for (const pid of [rootPid, busyPid, idlePid]) {
      try {
        if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
        else process.kill(pid, 'SIGKILL')
      } catch {
        // Already dead.
      }
    }
    await waitFor(() => !isPidAlive(rootPid) && !isPidAlive(busyPid) && !isPidAlive(idlePid), 5000)
    // The manual node.stop RPC is gone; mark the idle root stopped so crash recovery only counts busy + idle.
    const crashDb = new StudioDb(dbPath)
    crashDb.db.prepare("UPDATE nodes SET status = 'stopped' WHERE id = ?").run(root.id)
    crashDb.close()

    const k2 = await bootKernel(dbPath, stateDir, { autoRestore: true })
    const status = await waitRecoveryFinished(k2)
    expect(status.source).toBe('crash')
    expect(status.phase).toBe('completed')
    expect(status.total).toBe(2)

    await waitFor(() => countContinues(k2, busy.id, 'crash-busy') >= 1)
    await sleep(250)
    expect(countContinues(k2, busy.id, 'crash-busy')).toBe(1)
    expect(k2.db.getRecoveryEntry(busy.id)).toMatchObject({ source: 'crash', state: 'continued' })
    expect(k2.pty.isLive(idle.id)).toBe(false)
    expect(countContinues(k2, idle.id, 'crash-idle')).toBe(0)
    expect(k2.db.getRecoveryEntry(idle.id)).toMatchObject({
      source: 'crash',
      state: 'dormant',
      needs_continue: false,
    })
    expect(status.dormant).toBe(1)
    expect(status.restored).toBe(1)
    expect(k2.db.getNode(idle.id)).toMatchObject({
      status: 'stopped',
      session_id: 'crash-sess-i',
    })
  }, 30000)

  it('honors auto_restore_on_startup=false and auto_continue_interrupted=false', async () => {
    const home = makeDir('studio-rec-off-home-')
    const rootDir = makeDir('studio-rec-off-root-')
    const stateDir = makeDir('studio-rec-off-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'settings.db')

    const k1 = await bootKernel(dbPath, stateDir, { autoRestore: false })
    const p = k1.service.createProject({ name: 'off-p', root_dir: rootDir })
    const { task } = await k1.service.createTask({
      project_id: p.id,
      name: 'off-t',
      preset_id: 'rec-busy',
      root_name: 'off-busy',
    })
    await k1.service.setNodeSession(task.id, task.root_node_id, 'sess-off')
    await waitFor(() => k1.db.getNode(task.root_node_id)?.status === 'running')
    k1.db.updateRecoverySettings({ auto_restore_on_startup: false })
    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, stateDir, { autoRestore: true })
    const s2 = await waitRecoveryFinished(k2)
    expect(s2.skipped).toBe(1)
    expect(k2.pty.isLive(task.root_node_id)).toBe(false)
    const stoppedNode = k2.db.getNode(task.root_node_id)
    expect(stoppedNode?.status).toBe('stopped')
    if (!stoppedNode) throw new Error('Missing stopped root node')
    // Fresh PtyManager hydrates stopped offsets from disk logs; post-restart output must advance past it (AGENTS.md #4).
    const hydratedOffset = k2.pty.getSnapshotWithOffset(stoppedNode).total_chars
    expect(hydratedOffset).toBeGreaterThan(0)

    k2.db.updateRecoverySettings({
      auto_restore_on_startup: true,
      auto_continue_interrupted: false,
    })
    await k2.service.startNode(task.id, task.root_node_id)
    await waitFor(() => k2.pty.peek(stoppedNode, 20).includes('FAKE READY'))
    expect(k2.pty.getSnapshotWithOffset(stoppedNode).total_chars).toBeGreaterThan(hydratedOffset)
    k2.pty.writeInput(task.root_node_id, 'BUSY\r')
    await waitFor(() => k2.db.getNode(task.root_node_id)?.status === 'running')
    await shutdownKernel(k2)

    const k3 = await bootKernel(dbPath, stateDir, { autoRestore: true })
    const s3 = await waitRecoveryFinished(k3)
    expect(s3.restored).toBe(1)
    expect(s3.continued).toBe(0)
    expect(k3.pty.isLive(task.root_node_id)).toBe(true)
    expect(countContinues(k3, task.root_node_id, 'off-busy')).toBe(0)
  }, 30000)

  it('supports cancelRecovery, retryFailedRecovery, dismissRecovery, and human-takeover skip', async () => {
    const home = makeDir('studio-rec-ctl-home-')
    const rootDir = makeDir('studio-rec-ctl-root-')
    const stateDir = makeDir('studio-rec-ctl-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'ctl.db')

    const k1 = await bootKernel(dbPath, stateDir, { autoRestore: false })
    const p = k1.service.createProject({ name: 'ctl-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: p.id,
      name: 'ctl-t',
      preset_id: 'rec-busy',
      root_name: 'human-takeover',
    })
    await k1.service.setNodeSession(task.id, root.id, 'sess-human')
    const failing = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'flaky-worker',
      preset_id: 'rec-fail',
      start: false,
    })
    await k1.service.setNodeSession(task.id, failing.id, 'sess-flaky')
    const extra1 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'extra-1',
      preset_id: 'rec-busy',
    })
    const extra2 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'extra-2',
      preset_id: 'rec-busy',
    })
    await waitFor(() => k1.db.getNode(root.id)?.status === 'running')
    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, stateDir, {
      autoRestore: false,
      recoveryOptions: { concurrency: 1, staggerMs: 120, readyTimeoutMs: 6000 },
    })
    const now = Date.now()
    k2.db.replaceRecoveryEntries([
      ...k2.db.listRecoveryEntries(),
      {
        node_id: failing.id,
        task_id: task.id,
        project_id: p.id,
        node_name: failing.name,
        source: 'shutdown',
        was_status: 'running',
        needs_continue: true,
        had_interaction: false,
        session_id: 'sess-flaky',
        priority: 50,
        state: 'pending',
        error: null,
        captured_at: now,
        continued_at: null,
        updated_at: now,
      },
    ])

    // Human takeover: type while waitUntilReadyForRecovery is pending on the first item.
    const firstItem = k2.db.listRecoveryEntries()[0]!
    const runPromise = k2.recovery.start()
    await waitFor(() => k2.db.getRecoveryEntry(firstItem.node_id)?.state === 'restored', 5000, 5)
    k2.pty.writeInput(firstItem.node_id, 'manual-cmd')
    // Cancel remaining queued items once the first item has been dequeued.
    k2.recovery.cancel()
    await runPromise
    const afterCancel = k2.recovery.getStatus()
    expect(afterCancel.phase).toBe('cancelled')
    expect(k2.db.getRecoveryEntry(firstItem.node_id)?.continued_at).toBeNull()
    if (firstItem.node_id === root.id) {
      expect(countContinues(k2, root.id, 'human-takeover')).toBe(0)
    }

    // Re-run cancelled items to let flaky-worker fail naturally (exits -> stopped).
    k2.db.markRecoveryPendingWhere(['cancelled'], 'pending')
    await k2.recovery.start({ force: true })
    await waitFor(() => k2.recovery.getStatus().phase === 'completed')
    expect(k2.db.getRecoveryEntry(failing.id)?.state).toBe('failed')

    // Fix flaky-worker's preset to an idle fake-cli and retry only the failed item.
    k2.service.upsertPreset({
      id: 'rec-fail',
      display_name: 'rec-fail',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_MODE: 'recovery', FAKE_CLI_START_BUSY: '0', FAKE_CLI_STATE_DIR: stateDir },
    })
    k2.db.updateRecoveryEntry(failing.id, { needs_continue: false })
    k2.recovery.retryFailed()
    await k2.recovery.start()
    await waitFor(() => k2.recovery.getStatus().phase === 'completed')
    expect(k2.db.getRecoveryEntry(failing.id)?.state).toBe('restored')
    expect(k2.pty.isLive(failing.id)).toBe(true)

    const dismissed = k2.recovery.dismiss()
    expect(dismissed.phase).toBe('idle')
    expect(k2.db.listRecoveryEntries()).toEqual([])
    expect(k2.pty.isLive(extra1.id) || k2.db.getNode(extra1.id)?.status !== 'running').toBe(true)
    expect(k2.pty.isLive(extra2.id) || k2.db.getNode(extra2.id)?.status !== 'running').toBe(true)
  }, 30000)

  it('strips inherited loopback proxies while preserving explicit preset.env proxies', async () => {
    const home = makeDir('studio-rec-proxy-home-')
    const rootDir = makeDir('studio-rec-proxy-root-')
    const stateDir = makeDir('studio-rec-proxy-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'proxy.db')

    const deadPort = await reserveClosedPort()
    const { port: livePort } = await listenTcp()
    setEnv('HTTP_PROXY', `http://127.0.0.1:${deadPort}`)
    setEnv('https_proxy', `http://127.0.0.1:${deadPort}`)
    setEnv('HTTPS_PROXY', `http://127.0.0.1:${livePort}`)
    setEnv('ALL_PROXY', 'http://proxy.external.example:8080')

    const kernel = await bootKernel(dbPath, stateDir, { autoRestore: false })
    kernel.service.upsertPreset({
      id: 'rec-explicit-proxy',
      display_name: 'rec-explicit-proxy',
      command: process.execPath,
      args: [fixturePath],
      env: {
        FAKE_CLI_MODE: 'recovery',
        FAKE_CLI_START_BUSY: '0',
        FAKE_CLI_STATE_DIR: stateDir,
        FAKE_CLI_PID_DIR: stateDir,
        HTTP_PROXY: `http://127.0.0.1:${deadPort}`,
        HTTPS_PROXY: `http://127.0.0.1:${livePort}`,
      },
    })
    const p = kernel.service.createProject({ name: 'proxy-p', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: p.id,
      name: 'proxy-t',
      preset_id: 'rec-idle',
      root_name: 'proxy-clean',
    })
    const explicit = await kernel.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'proxy-explicit',
      preset_id: 'rec-explicit-proxy',
    })
    await waitFor(
      () =>
        kernel.pty.peek(root, 20).includes('FAKE READY') &&
        kernel.pty.peek(explicit, 20).includes('FAKE READY')
    )

    const dumpEnv = async (node: AgentNode): Promise<Record<string, string | null>> => {
      kernel.pty.writeInput(node.id, 'ENVDUMP\r')
      await waitFor(() => kernel.pty.peek(node, 40).includes(`ENVDUMP_DONE[${node.name}]`))
      const text = kernel.pty.peek(node, 40)
      const result: Record<string, string | null> = {}
      for (const match of text.matchAll(
        new RegExp(`PROXY\\[${node.name}\\]\\s+(\\w+)=([^\\r\\n]*)`, 'g')
      )) {
        const key = match[1]!
        const rawValue = (match[2] ?? '').trim()
        result[key] = rawValue === '<unset>' ? null : rawValue
      }
      return result
    }

    const cleanEnv = await dumpEnv(root)
    expect(cleanEnv.HTTP_PROXY).toBeNull()
    expect(cleanEnv.https_proxy).toBe(
      process.platform === 'win32' ? `http://127.0.0.1:${livePort}` : null
    )
    expect(cleanEnv.HTTPS_PROXY).toBeNull()
    expect(cleanEnv.ALL_PROXY).toBe('http://proxy.external.example:8080')

    const explicitEnv = await dumpEnv(explicit)
    expect(explicitEnv.HTTP_PROXY).toBe(`http://127.0.0.1:${deadPort}`)
    expect(explicitEnv.HTTPS_PROXY).toBe(`http://127.0.0.1:${livePort}`)
    expect(explicitEnv.https_proxy).toBe(
      process.platform === 'win32' ? `http://127.0.0.1:${livePort}` : null
    )
  }, 20000)

  it('30 concurrent streaming PTYs: WS subscribe_terminal drops 100% of background frames and keeps echo latency + event-loop lag bounded', async () => {
    const home = makeDir('studio-rec-perf-home-')
    const rootDir = makeDir('studio-rec-perf-root-')
    const stateDir = makeDir('studio-rec-perf-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'perf.db')

    const kernel = await bootKernel(dbPath, stateDir, { autoRestore: false })
    const p = kernel.service.createProject({ name: 'perf-p', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: p.id,
      name: 'perf-t',
      preset_id: 'rec-stream',
      root_name: 'stream-01',
    })
    const background: AgentNode[] = []
    for (let i = 2; i <= 30; i += 1) {
      background.push(
        await kernel.service.recruit({
          task_id: task.id,
          parent_id: root.id,
          name: `stream-${String(i).padStart(2, '0')}`,
          preset_id: 'rec-stream',
        })
      )
    }
    await waitFor(() =>
      [root, ...background].every(
        (n) => kernel.pty.isLive(n.id) && kernel.pty.getHistory(n).includes('STREAM READY')
      )
    )

    const wsUrl = `${kernel.server.url.replace(/^http/, 'ws')}/ws?token=${kernel.masterToken}`
    const ws = new WebSocket(wsUrl)
    sockets.push(ws)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once('open', () => resolveOpen())
      ws.once('error', rejectOpen)
    })

    const frameCounts = new Map<string, number>()
    const pendingEchoes = new Map<string, number>()
    const latencies: number[] = []
    let accumulated = ''

    ws.on('message', (raw) => {
      const event = JSON.parse(raw.toString('utf8')) as {
        type: string
        node_id?: string
        data?: string
      }
      if (event.type !== 'terminal' || !event.node_id || typeof event.data !== 'string') return
      frameCounts.set(event.node_id, (frameCounts.get(event.node_id) ?? 0) + 1)
      if (event.node_id !== root.id) return
      accumulated += event.data
      for (const [hex, sentAt] of pendingEchoes) {
        if (accumulated.includes(`STREAM_ECHO[${hex}]`)) {
          latencies.push(performance.now() - sentAt)
          pendingEchoes.delete(hex)
        }
      }
    })

    ws.send(JSON.stringify({ type: 'subscribe_terminal', node_id: root.id }))
    await waitFor(() => (frameCounts.get(root.id) ?? 0) > 0, 5000, 20)
    frameCounts.clear()
    accumulated = ''

    const histogram = monitorEventLoopDelay({ resolution: 10 })
    histogram.enable()
    const totalKeys = 40
    const benchStart = performance.now()
    for (let i = 0; i < totalKeys; i += 1) {
      const token = `k-${String(i).padStart(3, '0')}\r`
      const hex = Buffer.from(token, 'utf8').toString('hex')
      pendingEchoes.set(hex, performance.now())
      ws.send(JSON.stringify({ type: 'terminal_input', node_id: root.id, data: token }))
      await sleep(40)
    }
    await waitFor(() => pendingEchoes.size === 0, 8000, 20)
    // Let background streaming continue briefly to prove sustained 0-frame filtering.
    await sleep(600)
    const totalDurationMs = performance.now() - benchStart
    histogram.disable()

    const sorted = [...latencies].sort((a, b) => a - b)
    const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? Number.POSITIVE_INFINITY
    const p95 =
      sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ??
      Number.POSITIVE_INFINITY
    const lagP95Ms = Number(histogram.percentile(95)) / 1e6
    const backgroundFrames = background.reduce((sum, n) => sum + (frameCounts.get(n.id) ?? 0), 0)
    const activeFrames = frameCounts.get(root.id) ?? 0

    console.info(
      `[30-PTY bench] keys=${latencies.length}/${totalKeys} echo_p50=${p50.toFixed(2)}ms echo_p95=${p95.toFixed(2)}ms loop_lag_p95=${lagP95Ms.toFixed(2)}ms duration=${totalDurationMs.toFixed(0)}ms active_ws_frames=${activeFrames} background_ws_frames=${backgroundFrames}`
    )

    expect(latencies).toHaveLength(totalKeys)
    expect(backgroundFrames).toBe(0)
    expect(activeFrames).toBeGreaterThan(0)
    expect(p50).toBeLessThan(150)
    expect(p95).toBeLessThan(300)
    expect(lagP95Ms).toBeLessThan(150)

    const bgSnapshot = await kernel.pty.getSnapshotAsync(background[0]!)
    expect(bgSnapshot.serialized).toBe(true)
    expect(bgSnapshot.data).toContain('[stream')
  }, 40000)
})

interface WsRecorder {
  ws: WebSocket
  terminalFrames: Array<{ node_id: string; data: string }>
}

const connectMasterWs = async (kernel: Kernel, subscribe?: string): Promise<WsRecorder> => {
  const query = `token=${encodeURIComponent(kernel.masterToken)}${
    subscribe !== undefined ? `&subscribe=${encodeURIComponent(subscribe)}` : ''
  }`
  const ws = new WebSocket(`${kernel.server.url.replace(/^http/, 'ws')}/ws?${query}`)
  sockets.push(ws)
  const recorder: WsRecorder = { ws, terminalFrames: [] }
  ws.on('message', (raw) => {
    const event = JSON.parse(raw.toString('utf8')) as {
      type: string
      node_id?: string
      data?: string
    }
    if (event.type === 'terminal' && event.node_id && typeof event.data === 'string') {
      recorder.terminalFrames.push({ node_id: event.node_id, data: event.data })
    }
  })
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.once('open', () => resolveOpen())
    ws.once('error', rejectOpen)
  })
  return recorder
}

describe('Phase 3 regression guards (real PTY + real WS)', () => {
  it.skipIf(process.platform === 'win32')(
    'graceful stop() preserves tail shutdown output and real exit_code=7 in history and disk log',
    async () => {
      const home = makeDir('studio-p3-stop-home-')
      const rootDir = makeDir('studio-p3-stop-root-')
      const stateDir = makeDir('studio-p3-stop-state-')
      setEnv('AGENT_STUDIO_HOME', home)
      const dbPath = join(home, 'stop.db')

      const kernel = await bootKernel(dbPath, stateDir, { autoRestore: false })
      kernel.service.upsertPreset({
        id: 'rec-graceful-exit',
        display_name: 'rec-graceful-exit',
        command: process.execPath,
        args: [
          '-e',
          "process.on('SIGTERM',()=>{console.log('FINAL_SHUTDOWN_OUTPUT');setTimeout(()=>process.exit(7),220)});console.log('GRACEFUL_READY');setInterval(()=>{},1000)",
        ],
      })
      const p = kernel.service.createProject({ name: 'p3-stop-p', root_dir: rootDir })
      const { root } = await kernel.service.createTask({
        project_id: p.id,
        name: 'p3-stop-t',
        preset_id: 'rec-graceful-exit',
        root_name: 'graceful-tail',
      })
      await waitFor(() => kernel.pty.peek(root, 30).includes('GRACEFUL_READY'))

      const recorder = await connectMasterWs(kernel, root.id)
      await kernel.pty.stop(root.id, { graceful: true })
      await kernel.pty.flushPendingLogs(root.id)

      expect(kernel.pty.isLive(root.id)).toBe(false)
      expect(kernel.db.getNode(root.id)).toMatchObject({ status: 'stopped', exit_code: 7 })

      const history = kernel.pty.getHistory(kernel.db.getNode(root.id)!)
      expect(history).toContain('FINAL_SHUTDOWN_OUTPUT')
      expect(history).toContain('── exited (7) ──')

      const logInfo = kernel.pty.getLogFileInfo(root)
      expect(existsSync(logInfo.path)).toBe(true)
      const diskLog = readFileSync(logInfo.path, 'utf8')
      expect(diskLog).toContain('FINAL_SHUTDOWN_OUTPUT')
      expect(diskLog).toContain('── exited (7) ──')

      await waitFor(() =>
        recorder.terminalFrames.some(
          (f) => f.node_id === root.id && f.data.includes('FINAL_SHUTDOWN_OUTPUT')
        )
      )
      expect(recorder.terminalFrames.every((f) => f.node_id === root.id)).toBe(true)
    },
    20000
  )

  it.skipIf(process.platform === 'win32')(
    'restarting the same node during graceful stop-wait never lets old stop() overwrite new status to stopped (AGENTS.md #5)',
    async () => {
      const home = makeDir('studio-p3-race-home-')
      const rootDir = makeDir('studio-p3-race-root-')
      const stateDir = makeDir('studio-p3-race-state-')
      setEnv('AGENT_STUDIO_HOME', home)
      const dbPath = join(home, 'race.db')

      const kernel = await bootKernel(dbPath, stateDir, { autoRestore: false })
      kernel.service.upsertPreset({
        id: 'rec-slow-term',
        display_name: 'rec-slow-term',
        command: process.execPath,
        args: [
          '-e',
          "process.on('SIGTERM',()=>{setTimeout(()=>process.exit(0),750)});console.log('SLOW_READY:'+process.pid);setInterval(()=>{},1000)",
        ],
      })
      const p = kernel.service.createProject({ name: 'p3-race-p', root_dir: rootDir })
      const { task, root } = await kernel.service.createTask({
        project_id: p.id,
        name: 'p3-race-t',
        preset_id: 'rec-slow-term',
        root_name: 'stop-start-race',
      })
      await waitFor(() => /SLOW_READY:(\d+)/.test(kernel.pty.peek(root, 30)))
      const firstPid = Number(/SLOW_READY:(\d+)/.exec(kernel.pty.peek(root, 30))?.[1] ?? '0')
      trackedPids.add(firstPid)
      expect(firstPid).toBeGreaterThan(0)

      const oldStop = kernel.pty.stop(root.id, { graceful: true, waitMs: 3000 })
      await sleep(80)
      await kernel.service.startNode(task.id, root.id)
      let secondPid = 0
      await waitFor(() => {
        const match = /SLOW_READY:(\d+)/.exec(kernel.pty.getHistory(root))
        secondPid = Number(match?.[1] ?? '0')
        return kernel.pty.isLive(root.id) && secondPid > 0 && secondPid !== firstPid
      })
      trackedPids.add(secondPid)

      await oldStop
      await sleep(250)
      expect(isPidAlive(firstPid)).toBe(false)
      expect(isPidAlive(secondPid)).toBe(true)
      expect(kernel.pty.isLive(root.id)).toBe(true)
      const current = kernel.db.getNode(root.id)!
      expect(['starting', 'running', 'idle']).toContain(current.status)
      expect(current.exit_code).toBeNull()
    },
    20000
  )

  it('very-early cancelRecovery() right after bootstrapKernel is not overwritten by automatic start()', async () => {
    const home = makeDir('studio-p3-early-home-')
    const rootDir = makeDir('studio-p3-early-root-')
    const stateDir = makeDir('studio-p3-early-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'early.db')

    const k1 = await bootKernel(dbPath, stateDir, { autoRestore: false })
    const p = k1.service.createProject({ name: 'p3-early-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: p.id,
      name: 'p3-early-t',
      preset_id: 'rec-busy',
      root_name: 'early-cancel',
    })
    await k1.service.setNodeSession(task.id, root.id, 'sess-early-cancel')
    await waitFor(() => k1.db.getNode(root.id)?.status === 'running')
    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, stateDir, { autoRestore: true })
    const cancelled = k2.service.cancelRecovery()
    expect(cancelled.phase).toBe('cancelled')

    await sleep(200)
    expect(k2.recovery.getStatus().phase).toBe('cancelled')
    expect(k2.pty.isLive(root.id)).toBe(false)
    expect(k2.db.listRecoveryEntries().every((e) => e.state === 'cancelled')).toBe(true)

    const res = await fetch(`${k2.server.url}/rpc/getRecoveryStatus`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${k2.masterToken}`,
      },
      body: '{}',
    })
    const payload = (await res.json()) as { ok: boolean; data: RecoveryStatus }
    expect(payload.ok).toBe(true)
    expect(payload.data.phase).toBe('cancelled')
    expect(payload.data.items.every((item) => item.state === 'cancelled')).toBe(true)
  }, 20000)

  it('multiple master WS clients keep independent subscriptions and /ws?subscribe=__none__ leaks 0 initial frames', async () => {
    const home = makeDir('studio-p3-ws-home-')
    const rootDir = makeDir('studio-p3-ws-root-')
    const stateDir = makeDir('studio-p3-ws-state-')
    setEnv('AGENT_STUDIO_HOME', home)
    const dbPath = join(home, 'ws.db')

    const kernel = await bootKernel(dbPath, stateDir, { autoRestore: false })
    const p = kernel.service.createProject({ name: 'p3-ws-p', root_dir: rootDir })
    const { task, root: nodeA } = await kernel.service.createTask({
      project_id: p.id,
      name: 'p3-ws-t',
      preset_id: 'rec-stream',
      root_name: 'stream-a',
    })
    const nodeB = await kernel.service.recruit({
      task_id: task.id,
      parent_id: nodeA.id,
      name: 'stream-b',
      preset_id: 'rec-stream',
    })
    const nodeC = await kernel.service.recruit({
      task_id: task.id,
      parent_id: nodeA.id,
      name: 'stream-c',
      preset_id: 'rec-stream',
    })
    await waitFor(() =>
      [nodeA, nodeB, nodeC].every(
        (n) => kernel.pty.isLive(n.id) && kernel.pty.getHistory(n).includes('STREAM READY')
      )
    )

    const wsNone = await connectMasterWs(kernel, '__none__')
    const wsEmpty = await connectMasterWs(kernel, '')
    const wsA = await connectMasterWs(kernel, nodeA.id)
    const wsB = await connectMasterWs(kernel, '__none__')

    await sleep(250)
    expect(wsNone.terminalFrames).toHaveLength(0)
    expect(wsEmpty.terminalFrames).toHaveLength(0)
    expect(wsB.terminalFrames).toHaveLength(0)

    wsB.ws.send(JSON.stringify({ type: 'subscribe_terminal', node_id: nodeB.id }))
    await waitFor(
      () =>
        wsA.terminalFrames.some((f) => f.node_id === nodeA.id) &&
        wsB.terminalFrames.some((f) => f.node_id === nodeB.id)
    )
    await sleep(350)

    expect(wsNone.terminalFrames).toHaveLength(0)
    expect(wsEmpty.terminalFrames).toHaveLength(0)
    expect(wsA.terminalFrames.length).toBeGreaterThan(0)
    expect(wsA.terminalFrames.every((f) => f.node_id === nodeA.id)).toBe(true)
    expect(wsB.terminalFrames.length).toBeGreaterThan(0)
    expect(wsB.terminalFrames.every((f) => f.node_id === nodeB.id)).toBe(true)

    wsA.ws.send(JSON.stringify({ type: 'subscribe_terminal', node_id: nodeC.id }))
    await waitFor(() => wsA.terminalFrames.some((f) => f.node_id === nodeC.id))
    wsA.terminalFrames.length = 0
    await sleep(350)
    expect(wsA.terminalFrames.length).toBeGreaterThan(0)
    expect(wsA.terminalFrames.every((f) => f.node_id === nodeC.id)).toBe(true)
    expect(wsB.terminalFrames.every((f) => f.node_id === nodeB.id)).toBe(true)
    expect(wsNone.terminalFrames).toHaveLength(0)
    expect(wsEmpty.terminalFrames).toHaveLength(0)
  }, 20000)
})
