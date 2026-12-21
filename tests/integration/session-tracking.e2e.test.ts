import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { AutoSleepController } from '../../src/kernel/auto-sleep.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { AgentNode, HandoffNodeResult, StudioEvent, Task } from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-session-cli.mjs')
const execFileAsync = promisify(execFile)

const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25,
  describeState?: () => string
) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for condition${describeState ? `: ${describeState()}` : ''}`)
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

const bootKernel = async (
  dbPath: string,
  configDir: string,
  options: { autoRestore?: boolean } = {}
): Promise<Kernel> => {
  const kernel = await bootstrapKernel({
    dbPath,
    masterToken: 'session-tracking-token',
    autoRestore: options.autoRestore ?? false,
    recoveryOptions: { concurrency: 3, staggerMs: 100, readyTimeoutMs: 8000 },
  })
  kernels.push(kernel)
  kernel.service.upsertPreset({
    id: 'fake-claude',
    base_preset_id: 'claude',
    display_name: 'Fake Claude',
    command: process.execPath,
    args: [fixturePath],
    env: { CLAUDE_CONFIG_DIR: configDir },
  })
  return kernel
}

const shutdownKernel = async (kernel: Kernel) => {
  await kernel.shutdown()
  const idx = kernels.indexOf(kernel)
  if (idx >= 0) kernels.splice(idx, 1)
}

const extractSessionId = (kernel: Kernel, node: AgentNode, marker: string): string => {
  const history = kernel.pty.getHistory(node)
  const matches = [
    ...history.matchAll(new RegExp(`${marker}\\[${node.name}\\]\\s+([0-9a-f-]{36})`, 'g')),
  ]
  const last = matches.at(-1)
  if (!last?.[1]) throw new Error(`Missing ${marker} for ${node.name} in output:\n${history}`)
  return last[1]
}

afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Session lifecycle tracking + inherited env sanitization (real PTY)', () => {
  it('keeps live and sleeping sessions across project moves, cold recovery and cwd handoff', async () => {
    const home = makeDir('studio-scope-home-')
    const a = realpathSync(makeDir('studio-scope-a-'))
    const b = realpathSync(makeDir('studio-scope-b-'))
    const configDir = makeDir('studio-scope-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    setEnv('USERPROFILE', home)
    setEnv('AGENT_STUDIO_PROJECT_ID', 'stale-inherited')
    setEnv('AGENT_STUDIO_PROJECT_DIRS', 'stale-inherited')
    const dbPath = join(home, 'studio.db')
    const first = await bootKernel(dbPath, configDir)
    first.service.upsertPreset({
      id: 'fake-claude',
      base_preset_id: 'claude',
      display_name: 'Fake Claude',
      command: process.execPath,
      args: [fixturePath],
      env: { CLAUDE_CONFIG_DIR: configDir, FAKE_RESUME_INPLACE: '1' },
    })
    const solo = await first.service.createTask({
      name: 'independent',
      preset_id: 'fake-claude',
      root_name: 'solo',
    })
    expect(first.db.listProjects()).toEqual([])
    const soloCwd = realpathSync(join(solo.task.storage_dir!, 'workspace'))
    await waitFor(() => first.db.getNode(solo.root.id)?.status === 'idle')
    expect(first.pty.getHistory(solo.root)).toContain(`CWD_CHECK[solo]=${soloCwd}`)
    expect(first.pty.getHistory(solo.root)).toContain(
      'AGENT_STUDIO_PROJECT_ID=<unset> AGENT_STUDIO_PROJECT_DIRS=<unset>'
    )
    expect(
      await first.service.send({
        task_id: solo.task.id,
        from_node_id: null,
        targets: [solo.root.id],
        body: 'solo prompt',
      })
    ).toMatchObject([{ delivery: 'delivered' }])
    await waitFor(() => first.pty.getHistory(solo.root).includes('solo prompt'))
    const soloReport = first.service.createUserReport({
      node_id: solo.root.id,
      title: 'Solo',
      body: 'ready',
    })
    first.service.markReportsRead(solo.task.id, soloReport.created_at)
    expect(first.db.getReportsLastReadAt(solo.task.id)).toBe(soloReport.created_at)
    expect(first.db.listMessages(solo.task.id, solo.root.id)).toHaveLength(1)
    await first.service.deleteTask(solo.task.id)
    expect(first.pty.isLive(solo.root.id)).toBe(false)
    expect(first.db.listTasks()).toEqual([])

    const p1 = first.service.createProject({ name: 'A', directories: [a, b] })
    const p2 = first.service.createProject({ name: 'B', directories: [b] })
    const { task, root } = await first.service.createTask({
      project_id: p1.id,
      name: 'moving task',
      preset_id: 'fake-claude',
      root_name: 'root',
    })
    const worker = await first.service.recruit(
      {
        task_id: task.id,
        name: 'worker',
        preset_id: 'fake-claude',
        cwd: b,
      },
      root.id
    )
    await waitFor(() =>
      [root, worker].every(
        (node) =>
          first.db.getNode(node.id)?.status === 'idle' &&
          Boolean(first.db.getNode(node.id)?.session_id)
      )
    )
    const rootSession = extractSessionId(first, root, 'SESSION_READY')
    const workerSession = extractSessionId(first, worker, 'SESSION_READY')
    expect(first.pty.getHistory(root)).toContain(`AGENT_STUDIO_PROJECT_ID=${p1.id}`)
    expect(first.pty.getHistory(root)).toContain(
      `AGENT_STUDIO_PROJECT_DIRS=${JSON.stringify([a, b])}`
    )
    const pid = first.pty.liveNodes.get(root.id)?.proc.pid
    expect(pid).toBeTruthy()
    const storage = task.storage_dir!
    expect(existsSync(join(a, '.agent-studio'))).toBe(false)
    expect(existsSync(join(b, '.agent-studio'))).toBe(false)
    first.pty.writeInput(root.id, 'before-move\r')
    await waitFor(() => first.pty.getHistory(root).includes('ACK[root] before-move'))
    await waitFor(() => first.db.getNode(root.id)?.status === 'idle')
    const logPath = first.pty.getLogFileInfo(root).path
    first.pty.setFocusedNodes(new Set([root.id]))
    first.db.updateNode(root.id, { keep_awake: 1 })
    const sleepController = new AutoSleepController(
      {
        db: first.db,
        liveNodes: first.pty.liveNodes,
        screen: first.pty.screen,
        lifecycle: first.pty.lifecycle,
        sessions: first.pty.sessions,
        wakes: first.pty.wakes,
        disconnects: first.pty.disconnects,
        stopNode: (id) => first.pty.stop(id),
        getSettings: () => ({ ...first.db.getRecoverySettings(), auto_sleep_idle_minutes: 1 }),
      },
      { now: () => Date.now() + 120_000, minResidencyMs: 0 }
    )
    try {
      const sleepBlocker = () => {
        const live = first.pty.liveNodes.get(worker.id)
        return live ? sleepController.checkBlocker(live, Date.now() + 120_000, 60_000) : 'not_live'
      }
      await waitFor(
        () => sleepBlocker() === null,
        10000,
        25,
        () => String(sleepBlocker())
      )
      await sleepController.tick()
    } finally {
      sleepController.stop()
    }
    expect(first.pty.isLive(worker.id)).toBe(false)
    expect(first.db.getNode(worker.id)?.session_id).toBe(workerSession)

    const rpc = async <T>(
      kernel: Kernel,
      method: string,
      body: Record<string, unknown>
    ): Promise<T> => {
      const response = await fetch(`${kernel.server.url}/rpc/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${kernel.masterToken}`,
        },
        body: JSON.stringify(body),
      })
      const result = (await response.json()) as { ok: boolean; data: T; error?: string }
      if (!response.ok || !result.ok) throw new Error(result.error ?? method)
      return result.data
    }
    const events: StudioEvent[] = []
    const ws = new WebSocket(
      `${first.server.url.replace(/^http/, 'ws')}/ws?token=${first.masterToken}`
    )
    try {
      ws.on('message', (raw) => events.push(JSON.parse(raw.toString()) as StudioEvent))
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws.once('open', resolveOpen)
        ws.once('error', rejectOpen)
      })
      const membershipEvents = () =>
        events.filter((event) => event.type === 'tasks' || event.type === 'projects')
      await rpc<Task>(first, 'task.move', { id: task.id, project_id: p2.id })
      await waitFor(() => membershipEvents().length >= 2)
      expect(membershipEvents()).toMatchObject([
        { type: 'tasks', project_id: p2.id, tasks: [{ id: task.id }] },
        { type: 'tasks', project_id: p1.id, tasks: [] },
      ])
      events.length = 0
      await rpc(first, 'project.delete', { id: p2.id })
      await waitFor(() => membershipEvents().length >= 3)
      expect(membershipEvents()).toMatchObject([
        { type: 'tasks', project_id: null, tasks: [{ id: task.id }] },
        { type: 'tasks', project_id: p2.id, tasks: [] },
        { type: 'projects' },
      ])
      expect(
        events.some(
          (event) => event.type === 'nodes' && event.task_id === task.id && event.nodes.length === 0
        )
      ).toBe(false)
    } finally {
      ws.close()
    }
    expect(first.pty.liveNodes.get(root.id)?.proc.pid).toBe(pid)
    expect(first.pty.isLive(worker.id)).toBe(false)
    expect(first.db.getTask(task.id)).toMatchObject({ project_id: null, storage_dir: storage })
    expect(first.db.getNode(root.id)).toMatchObject({ cwd: a, session_id: rootSession })
    expect(first.db.getNode(worker.id)).toMatchObject({ cwd: b, session_id: workerSession })
    expect(first.pty.getLogFileInfo(root).path).toBe(logPath)
    const cliEnv = {
      ...process.env,
      AGENT_STUDIO_URL: first.server.url,
      AGENT_STUDIO_TOKEN: first.db.getNodeAuthToken(root.id)!,
      AGENT_STUDIO_NODE_ID: root.id,
    }
    const cli = resolve(import.meta.dirname, '../../src/cli/studio.ts')
    const who = await execFileAsync(process.execPath, [cli, 'whoami', '--json'], { env: cliEnv })
    expect(JSON.parse(who.stdout)).toMatchObject({ project: null, task: { id: task.id } })
    const tasks = await execFileAsync(process.execPath, [cli, 'tasks'], { env: cliEnv })
    expect(tasks.stdout).toContain('Unassigned tasks')
    await execFileAsync(
      process.execPath,
      [cli, 'report', '--user', '--title', 'Moved', 'kept history'],
      { env: cliEnv }
    )
    expect(first.db.listUserReports(task.id)).toHaveLength(1)
    await first.service.startNode(task.id, worker.id)
    await waitFor(
      () =>
        first.pty.isLive(worker.id) &&
        first.pty.getHistory(worker).includes(`RESUME_ARG[worker]=${workerSession}`)
    )
    expect(first.pty.getHistory(worker)).toContain(
      'AGENT_STUDIO_PROJECT_ID=<unset> AGENT_STUDIO_PROJECT_DIRS=<unset>'
    )
    await waitFor(() => first.db.getNode(worker.id)?.status === 'idle')
    await shutdownKernel(first)

    const restored = await bootstrapKernel({
      dbPath,
      masterToken: 'session-tracking-token',
      autoRestore: false,
      recoveryOptions: { concurrency: 2, staggerMs: 100, readyTimeoutMs: 8000 },
    })
    kernels.push(restored)
    expect(restored.db.listRecoveryEntries().map((entry) => entry.project_id)).toEqual([null, null])
    await restored.recovery.start({ force: true })
    expect(restored.db.listRecoveryEntries().map((entry) => entry.state)).toEqual([
      'dormant',
      'dormant',
    ])
    expect(restored.pty.isLive(root.id)).toBe(false)
    expect(restored.pty.isLive(worker.id)).toBe(false)
    await restored.service.startNode(task.id, root.id)
    await restored.service.startNode(task.id, worker.id)
    await waitFor(() =>
      [root, worker].every(
        (node) => restored.pty.isLive(node.id) && restored.db.getNode(node.id)?.status === 'idle'
      )
    )
    expect(restored.db.getNode(root.id)).toMatchObject({ cwd: a, session_id: rootSession })
    expect(restored.db.getNode(worker.id)).toMatchObject({ cwd: b, session_id: workerSession })
    expect(restored.db.listUserReports(task.id)).toHaveLength(1)
    const restoredPid = restored.pty.liveNodes.get(root.id)?.proc.pid
    await expect(
      rpc(restored, 'node.handoff', {
        task_id: task.id,
        target: root.id,
        cwd: join(a, 'missing'),
        handoff: true,
      })
    ).rejects.toThrow(/Directory/)
    await expect(
      rpc(restored, 'node.switch', { task_id: task.id, target: root.id, cwd: b, handoff: false })
    ).rejects.toThrow(/接力/)
    await expect(
      rpc(restored, 'node.handoff', {
        task_id: task.id,
        target: root.id,
        cwd: b,
        handoff: true,
        session_id: rootSession,
      })
    ).rejects.toThrow(/全新会话/)
    expect(restored.pty.liveNodes.get(root.id)?.proc.pid).toBe(restoredPid)
    const result = await rpc<HandoffNodeResult>(restored, 'node.handoff', {
      task_id: task.id,
      target: root.id,
      preset_id: 'fake-claude',
      cwd: b,
      handoff: true,
    })
    await waitFor(
      () =>
        restored.pty.isLive(root.id) &&
        Boolean(restored.db.getNode(root.id)?.session_id) &&
        restored.db.getNode(root.id)?.session_id !== rootSession
    )
    expect(restored.pty.liveNodes.get(root.id)?.proc.pid).not.toBe(restoredPid)
    expect(restored.db.getNode(root.id)?.cwd).toBe(b)
    expect(restored.pty.getHistory(root)).toContain(`CWD_CHECK[root]=${b}`)
    expect(result.handoff_queued).toBe(true)
    expect(result.previous_session_id).toBe(rootSession)
    expect(result.handoff_file).toContain(join(storage, 'handoffs'))
    expect(readFileSync(result.handoff_file!, 'utf8')).toContain('before-move')
    expect(restored.pty.getLogFileInfo(root).path).toBe(logPath)
    expect(restored.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  }, 60_000)

  it('strips inherited CLAUDE_CODE_CHILD_SESSION / AGENT_STUDIO_* markers, follows forks + /clear in DB, and resumes the latest session after reboot', async () => {
    const home = makeDir('studio-sess-home-')
    const rootDir = makeDir('studio-sess-root-')
    const configDir = makeDir('studio-sess-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    setEnv('CLAUDE_CODE_CHILD_SESSION', '1')
    setEnv('CLAUDE_CODE_STARTER_SAVES_NOTHING', '1')
    setEnv('CLAUDE_CODE_SKIP_PROMPT_HISTORY', '1')
    setEnv('CLAUDECODE', '1')
    setEnv('CLAUDE_CODE_ENTRYPOINT', 'cli')
    setEnv('CLAUDE_CODE_SSE_PORT', '41234')
    setEnv('NO_COLOR', '1')
    setEnv('AGENT_STUDIO_NODE_ID', 'n-boss-host')
    setEnv('AGENT_STUDIO_TASK_ID', 't-boss-host')
    setEnv('AGENT_STUDIO_MASTER_TOKEN', 'inherited-master-token')
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    const project = k1.service.createProject({ name: 'sess-p', root_dir: rootDir })
    const { root } = await k1.service.createTask({
      project_id: project.id,
      name: 'sess-t',
      preset_id: 'fake-claude',
      root_name: 'worker-main',
    })

    await waitFor(() => k1.pty.getHistory(root).includes('SESSION_READY[worker-main]'))
    const output = k1.pty.getHistory(root)
    expect(output).not.toContain('Transcript saving is off')
    expect(output).toContain(`ENV_CHECK[worker-main]`)
    expect(output).toMatch(/CLAUDE_CODE_CHILD_SESSION=<unset>/)
    expect(output).toMatch(/CLAUDE_CODE_STARTER_SAVES_NOTHING=<unset>/)
    expect(output).toMatch(/CLAUDE_CODE_SKIP_PROMPT_HISTORY=<unset>/)
    expect(output).toMatch(/CLAUDECODE=<unset>/)
    expect(output).toMatch(/CLAUDE_CODE_ENTRYPOINT=<unset>/)
    expect(output).toMatch(/CLAUDE_CODE_SSE_PORT=<unset>/)
    expect(output).toMatch(/NO_COLOR=<unset>/)
    expect(output).toMatch(/AGENT_STUDIO_MASTER_TOKEN=<unset>/)
    expect(output).toContain(`AGENT_STUDIO_NODE_ID=${root.id}`)
    expect(output).not.toContain('n-boss-host')
    expect(output).toContain('RESUME_ARG[worker-main]=<none>')

    const initialId = extractSessionId(k1, root, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(root.id)?.session_id === initialId)
    await waitFor(() => k1.pty.liveNodes.get(root.id)?.hasCapturedSessionSinceStart === true)
    k1.pty.writeInput(root.id, '/clear\r')
    await waitFor(() => k1.pty.getHistory(root).includes('CLEARED[worker-main]'))
    const clearedId = extractSessionId(k1, root, 'CLEARED')
    expect(clearedId).not.toBe(initialId)
    await waitFor(() => k1.db.getNode(root.id)?.session_id === clearedId)
    await waitFor(() => k1.db.getNode(root.id)?.status === 'idle')

    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, configDir, { autoRestore: true })
    await waitFor(() => {
      const phase = k2.recovery.getStatus().phase
      return phase === 'completed' || phase === 'cancelled'
    })
    expect(k2.db.getRecoveryEntry(root.id)?.state).toBe('dormant')
    await k2.service.startNode(root.task_id, root.id)
    await waitFor(() => k2.pty.getHistory(root).includes(`RESUME_ARG[worker-main]=${clearedId}`))
    await waitFor(() => k2.db.getNode(root.id)?.status === 'idle')

    const restoredOutput = k2.pty.getHistory(root)
    expect(restoredOutput).toContain(`RESUME_ARG[worker-main]=${clearedId}`)
    expect(restoredOutput).not.toContain(`RESUME_ARG[worker-main]=${initialId}`)

    const postResumeForkId = extractSessionId(k2, root, 'SESSION_READY')
    expect(postResumeForkId).not.toBe(clearedId)
    await waitFor(() => k2.db.getNode(root.id)?.session_id === postResumeForkId)

    // A new unrelated file alone cannot steal the verified session binding.
    k2.pty.writeInput(root.id, 'FORK\r')
    await waitFor(() => k2.pty.getHistory(root).includes('FORKED[worker-main]'))
    expect(extractSessionId(k2, root, 'FORKED')).not.toBe(postResumeForkId)
    k2.pty.flushSessionCapture(root.id)
    expect(k2.db.getNode(root.id)?.session_id).toBe(postResumeForkId)
  }, 25000)

  it('keeps same-cwd sibling nodes bound to their own transcripts across startup and /clear', async () => {
    const home = makeDir('studio-sib-home-')
    const rootDir = makeDir('studio-sib-root-')
    const configDir = makeDir('studio-sib-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    const project = k1.service.createProject({ name: 'sib-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'sib-t',
      preset_id: 'fake-claude',
      root_name: 'sib-root',
    })
    await waitFor(() => k1.pty.getHistory(root).includes('SESSION_READY[sib-root]'))
    const rootSession = extractSessionId(k1, root, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(root.id)?.session_id === rootSession)

    const worker1 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'sib-w1',
      preset_id: 'fake-claude',
    })
    await waitFor(() => k1.pty.getHistory(worker1).includes('SESSION_READY[sib-w1]'))
    const w1Session = extractSessionId(k1, worker1, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(worker1.id)?.session_id === w1Session)

    const worker2 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'sib-w2',
      preset_id: 'fake-claude',
    })
    await waitFor(() => k1.pty.getHistory(worker2).includes('SESSION_READY[sib-w2]'))
    const w2Session = extractSessionId(k1, worker2, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(worker2.id)?.session_id === w2Session)

    expect(new Set([rootSession, w1Session, w2Session]).size).toBe(3)
    expect(k1.db.getNode(root.id)?.session_id).toBe(rootSession)
    expect(k1.db.getNode(worker1.id)?.session_id).toBe(w1Session)
    expect(k1.db.getNode(worker2.id)?.session_id).toBe(w2Session)

    // Keep a sibling actively chatting right before worker1 forks via /clear; it must not steal it.
    k1.pty.writeInput(worker2.id, 'hello\r')
    await waitFor(() => k1.pty.getHistory(worker2).includes('ACK[sib-w2] hello'))
    k1.pty.writeInput(worker1.id, '/clear\r')
    await waitFor(() => k1.pty.getHistory(worker1).includes('CLEARED[sib-w1]'))
    const w1Cleared = extractSessionId(k1, worker1, 'CLEARED')
    await waitFor(
      () => k1.db.getNode(worker1.id)?.session_id === w1Cleared,
      10000,
      50,
      () => {
        const slug = (k1.db.getNode(worker1.id)?.cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-')
        const dir = join(configDir, 'projects', slug)
        const files = readdirSync(dir).map(
          (f) => `${f}@${Math.round(statSync(join(dir, f)).mtimeMs)}`
        )
        const nodes = k1.db.listNodes(task.id).map((n) => `${n.name}=${n.session_id}`)
        return `want=${w1Cleared} nodes=${nodes.join(', ')} files=${files.join(', ')}`
      }
    )

    await sleep(400)
    k1.pty.flushSessionCapture(root.id)
    k1.pty.flushSessionCapture(worker2.id)
    expect(k1.db.getNode(root.id)?.session_id).toBe(rootSession)
    expect(k1.db.getNode(worker2.id)?.session_id).toBe(w2Session)
  }, 25000)

  it('captures the new session after handoffNode handoff and tracks /resume picker-style switches with same-cwd peers', async () => {
    const home = makeDir('studio-handoff-home-')
    const rootDir = makeDir('studio-handoff-root-')
    const configDir = makeDir('studio-handoff-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    const project = k1.service.createProject({ name: 'ho-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'ho-t',
      preset_id: 'fake-claude',
      root_name: 'ho-root',
    })
    await waitFor(() => k1.pty.getHistory(root).includes('SESSION_READY[ho-root]'))
    const rootSession = extractSessionId(k1, root, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(root.id)?.session_id === rootSession)

    const worker = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'ho-w1',
      preset_id: 'fake-claude',
    })
    await waitFor(() => k1.pty.getHistory(worker).includes('SESSION_READY[ho-w1]'))
    const beforeSwitch = extractSessionId(k1, worker, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(worker.id)?.session_id === beforeSwitch)

    // Give the startup session a real turn so the handoff artifact has transcript context.
    k1.pty.writeInput(worker.id, 'implement feature A\r')
    await waitFor(() => k1.pty.getHistory(worker).includes('ACK[ho-w1] implement feature A'))

    const switched = await k1.service.handoffNode({
      task_id: task.id,
      target: worker.id,
      preset_id: 'fake-claude',
      handoff: true,
      handoff_note: 'context full; continue feature A',
    })
    expect(switched.handoff_queued).toBe(true)
    expect(switched.transcript_paths.some((p) => p.includes(`${beforeSwitch}.jsonl`))).toBe(true)

    await waitFor(() => {
      const history = k1.pty.getHistory(worker)
      const latest = [...history.matchAll(/SESSION_READY\[ho-w1\]\s+([0-9a-f-]{36})/g)].at(-1)?.[1]
      return Boolean(
        latest && latest !== beforeSwitch && k1.db.getNode(worker.id)?.session_id === latest
      )
    })
    const afterSwitch = extractSessionId(k1, worker, 'SESSION_READY')
    expect(afterSwitch).not.toBe(beforeSwitch)
    expect(afterSwitch).not.toBe(rootSession)

    // Switching to an older session via /resume (different rootUuid) still binds to this node,
    // not to the same-cwd root peer.
    k1.pty.writeInput(worker.id, `/resume ${beforeSwitch}\r`)
    await waitFor(() => k1.pty.getHistory(worker).includes('RESUMED[ho-w1]'))
    const resumedId = extractSessionId(k1, worker, 'RESUMED')
    expect(resumedId).not.toBe(afterSwitch)
    expect(resumedId).not.toBe(beforeSwitch)
    await waitFor(() => k1.db.getNode(worker.id)?.session_id === resumedId)

    k1.pty.flushSessionCapture(root.id)
    k1.pty.flushSessionCapture(worker.id)
    expect(k1.db.getNode(root.id)?.session_id).toBe(rootSession)
    expect(k1.db.getNode(worker.id)?.session_id).toBe(resumedId)
  }, 25000)

  it('does not let a restarted node that resumed in-place adopt a same-cwd sibling /clear', async () => {
    const home = makeDir('studio-inplace-home-')
    const rootDir = makeDir('studio-inplace-root-')
    const configDir = makeDir('studio-inplace-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    setEnv('FAKE_RESUME_INPLACE', '1')
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    const project = k1.service.createProject({ name: 'ip-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'ip-t',
      preset_id: 'fake-claude',
      root_name: 'ip-root',
    })
    await waitFor(() => k1.pty.getHistory(root).includes('SESSION_READY[ip-root]'))
    const rootSession = extractSessionId(k1, root, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(root.id)?.session_id === rootSession)

    const worker = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'ip-w1',
      preset_id: 'fake-claude',
    })
    await waitFor(() => k1.pty.getHistory(worker).includes('SESSION_READY[ip-w1]'))
    const w1Session = extractSessionId(k1, worker, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(worker.id)?.session_id === w1Session)

    // Restart worker: it resumes in-place, so session_id never changes (hasCapturedSessionSinceStart stays false).
    await k1.service.restartNode(task.id, worker.id)
    await waitFor(() => k1.pty.getHistory(worker).includes(`RESUME_ARG[ip-w1]=${w1Session}`))
    await waitFor(() => k1.db.getNode(worker.id)?.status === 'idle')
    expect(k1.db.getNode(worker.id)?.session_id).toBe(w1Session)

    // Root /clears while the restarted worker is still inside its startup resume window.
    // Exact 10s resume-window boundaries are covered deterministically in session-disambiguation.test.ts.
    k1.pty.writeInput(root.id, '/clear\r')
    await waitFor(() => k1.pty.getHistory(root).includes('CLEARED[ip-root]'))
    const rootCleared = extractSessionId(k1, root, 'CLEARED')
    k1.pty.writeInput(root.id, 'root after clear\r')
    await waitFor(() => k1.pty.getHistory(root).includes('ACK[ip-root] root after clear'))
    await waitFor(() => k1.db.getNode(root.id)?.session_id === rootCleared)

    await sleep(400)
    k1.pty.flushSessionCapture(worker.id)
    expect(k1.db.getNode(root.id)?.session_id).toBe(rootCleared)
    expect(k1.db.getNode(worker.id)?.session_id).toBe(w1Session)
  }, 30000)

  it('keeps same-cwd nodes bound to their own forks during concurrent auto-restore even when a later-started node writes first', async () => {
    const home = makeDir('studio-conc-home-')
    const rootDir = makeDir('studio-conc-root-')
    const configDir = makeDir('studio-conc-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const bootDelayedKernel = async (autoRestore: boolean) => {
      const kernel = await bootKernel(dbPath, configDir, { autoRestore })
      kernel.service.upsertPreset({
        id: 'fake-claude-delayed',
        base_preset_id: 'claude',
        display_name: 'Fake Claude Delayed',
        command: process.execPath,
        args: [fixturePath],
        env: {
          CLAUDE_CONFIG_DIR: configDir,
          ...(autoRestore
            ? {
                FAKE_SESSION_START_DELAYS: JSON.stringify({
                  'conc-root': 1200,
                  'conc-w1': 80,
                  'conc-w2': 250,
                }),
              }
            : {}),
        },
      })
      return kernel
    }

    const k1 = await bootDelayedKernel(false)
    const project = k1.service.createProject({ name: 'conc-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'conc-t',
      preset_id: 'fake-claude-delayed',
      root_name: 'conc-root',
    })
    const worker1 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'conc-w1',
      preset_id: 'fake-claude-delayed',
    })
    const worker2 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'conc-w2',
      preset_id: 'fake-claude-delayed',
    })
    const nodes = [root, worker1, worker2]
    for (const node of nodes) {
      await waitFor(() => k1.pty.getHistory(node).includes(`SESSION_READY[${node.name}]`))
      const id = extractSessionId(k1, node, 'SESSION_READY')
      await waitFor(() => k1.db.getNode(node.id)?.session_id === id)
      k1.pty.writeInput(node.id, `hello from ${node.name}\r`)
      await waitFor(() =>
        k1.pty.getHistory(node).includes(`ACK[${node.name}] hello from ${node.name}`)
      )
    }
    const preRestartIds = new Map(nodes.map((n) => [n.id, k1.db.getNode(n.id)?.session_id]))

    await shutdownKernel(k1)

    const k2 = await bootDelayedKernel(true)
    await waitFor(() => {
      const phase = k2.recovery.getStatus().phase
      return phase === 'completed' || phase === 'cancelled'
    })

    const postRestoreIds = new Map<string, string>()
    for (const node of nodes) {
      await waitFor(() => k2.pty.getHistory(node).includes(`SESSION_READY[${node.name}]`))
      expect(k2.pty.getHistory(node)).toContain(
        `RESUME_ARG[${node.name}]=${preRestartIds.get(node.id)}`
      )
      postRestoreIds.set(node.id, extractSessionId(k2, node, 'SESSION_READY'))
    }

    await waitFor(
      () => nodes.every((n) => k2.db.getNode(n.id)?.session_id === postRestoreIds.get(n.id)),
      10000,
      50,
      () =>
        nodes
          .map(
            (n) =>
              `${n.name}: pty=${postRestoreIds.get(n.id)} db=${k2.db.getNode(n.id)?.session_id}`
          )
          .join(' | ')
    )
    for (const node of nodes) {
      k2.pty.flushSessionCapture(node.id)
      expect(k2.db.getNode(node.id)?.session_id).toBe(postRestoreIds.get(node.id))
    }
  }, 30000)

  it('binds 3 fresh same-cwd nodes to their pre-assigned --session-id transcripts on concurrent first prompts (worker-2 writes first, root last) and keeps ownership after kernel restart', async () => {
    const home = makeDir('studio-det-home-')
    const rootDir = makeDir('studio-det-root-')
    const configDir = makeDir('studio-det-claude-')
    const barrierDir = makeDir('studio-det-barrier-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    k1.service.upsertPreset({
      id: 'fake-claude-lazy',
      base_preset_id: 'claude',
      display_name: 'Fake Claude Lazy',
      command: process.execPath,
      args: [fixturePath],
      env: {
        CLAUDE_CONFIG_DIR: configDir,
        FAKE_SESSION_LAZY_WRITE: '1',
        FAKE_SESSION_PROMPT_BARRIER_DIR: barrierDir,
        FAKE_SESSION_PROMPT_BARRIER_SIZE: '3',
        FAKE_SESSION_ROUND_DELAYS: JSON.stringify({
          '1': { 'lazy-w2': 20, 'lazy-w1': 150, 'lazy-root': 300 },
        }),
      },
    })

    const launchStartedAt = Date.now()
    const project = k1.service.createProject({ name: 'det-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'det-t',
      preset_id: 'fake-claude-lazy',
      root_name: 'lazy-root',
    })
    const worker1 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'lazy-w1',
      preset_id: 'fake-claude-lazy',
    })
    const worker2 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'lazy-w2',
      preset_id: 'fake-claude-lazy',
    })
    const nodes = [root, worker1, worker2]
    for (const node of nodes) {
      await waitFor(() => k1.pty.getHistory(node).includes(`SESSION_READY[${node.name}]`))
    }
    // Deterministic --session-id launches must not serialize behind the 8s same-cwd startup lock.
    expect(Date.now() - launchStartedAt).toBeLessThan(6000)

    const expectedIds = new Map<string, string>()
    for (const node of nodes) {
      const argId = k1.pty
        .getHistory(node)
        .match(new RegExp(`SESSION_ID_ARG\\[${node.name}\\]=([0-9a-f-]{36})`))?.[1]
      expect(argId).toBeTruthy()
      expect(extractSessionId(k1, node, 'SESSION_READY')).toBe(argId)
      expect(k1.pty.getHistory(node)).toContain(`RESUME_ARG[${node.name}]=<none>`)
      expectedIds.set(node.id, argId!)
    }
    expect(new Set(expectedIds.values()).size).toBe(3)

    const slug = realpathSync(rootDir).replace(/[^a-zA-Z0-9]/g, '-')
    const transcriptDir = join(configDir, 'projects', slug)
    for (const node of nodes) {
      expect(k1.db.getNode(node.id)?.session_id).toBeNull()
    }

    const codewords = new Map<string, string>([
      [root.id, 'root codeword NEBULA-8042'],
      [worker1.id, 'worker one codeword QUARTZ-3197'],
      [worker2.id, 'worker two codeword EMBER-6615'],
    ])
    for (const node of nodes) {
      k1.pty.writeInput(node.id, `${codewords.get(node.id)}\r`)
    }
    for (const node of nodes) {
      await waitFor(() =>
        k1.pty.getHistory(node).includes(`ACK[${node.name}] ${codewords.get(node.id)}`)
      )
      await waitFor(() => k1.db.getNode(node.id)?.session_id === expectedIds.get(node.id))
    }

    const assertTranscriptOwnership = (boundIds: Map<string, string>) => {
      for (const node of nodes) {
        const id = boundIds.get(node.id)!
        const content = readFileSync(join(transcriptDir, `${id}.jsonl`), 'utf8')
        expect(content).toContain(codewords.get(node.id)!)
        for (const [otherId, otherCodeword] of codewords) {
          if (otherId !== node.id) expect(content).not.toContain(otherCodeword)
        }
      }
    }
    assertTranscriptOwnership(expectedIds)

    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, configDir, { autoRestore: true })
    k2.service.upsertPreset({
      id: 'fake-claude-lazy',
      base_preset_id: 'claude',
      display_name: 'Fake Claude Lazy',
      command: process.execPath,
      args: [fixturePath],
      env: {
        CLAUDE_CONFIG_DIR: configDir,
        FAKE_SESSION_LAZY_WRITE: '1',
      },
    })
    await waitFor(
      () => {
        const phase = k2.recovery.getStatus().phase
        return phase === 'completed' || phase === 'cancelled'
      },
      15000,
      50,
      () => JSON.stringify(k2.recovery.getStatus())
    )
    const restoredIds = new Map<string, string>()
    for (const node of nodes) {
      await waitFor(() => k2.pty.getHistory(node).includes(`SESSION_READY[${node.name}]`))
      const preRestartId = expectedIds.get(node.id)!
      const forkedId = extractSessionId(k2, node, 'SESSION_READY')
      expect(k2.pty.getHistory(node)).toContain(`RESUME_ARG[${node.name}]=${preRestartId}`)
      expect(k2.pty.getHistory(node)).toContain(`SESSION_ID_ARG[${node.name}]=<none>`)
      expect(forkedId).not.toBe(preRestartId)
      restoredIds.set(node.id, forkedId)
    }
    expect(new Set(restoredIds.values()).size).toBe(3)
    await waitFor(() =>
      nodes.every((node) => k2.db.getNode(node.id)?.session_id === restoredIds.get(node.id))
    )
    assertTranscriptOwnership(restoredIds)
    for (const node of nodes) {
      k2.pty.flushSessionCapture(node.id)
      expect(k2.db.getNode(node.id)?.session_id).toBe(restoredIds.get(node.id))
    }
  }, 40000)

  it('disambiguates 3 same-cwd nodes running concurrent /clear (same-ms lineage-less files) by matching each node to the transcript containing its own post-/clear prompt', async () => {
    const home = makeDir('studio-clr-home-')
    const rootDir = makeDir('studio-clr-root-')
    const configDir = makeDir('studio-clr-claude-')
    const barrierDir = makeDir('studio-clr-barrier-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    k1.service.upsertPreset({
      id: 'fake-claude-clear',
      base_preset_id: 'claude',
      display_name: 'Fake Claude Clear',
      command: process.execPath,
      args: [fixturePath],
      env: {
        CLAUDE_CONFIG_DIR: configDir,
        FAKE_SESSION_REALISTIC_CLEAR: '1',
        FAKE_SESSION_PROMPT_BARRIER_DIR: barrierDir,
        FAKE_SESSION_PROMPT_BARRIER_SIZE: '3',
        FAKE_SESSION_ROUND_DELAYS: JSON.stringify({
          '1': { 'clr-root': 10, 'clr-w1': 10, 'clr-w2': 10 },
          '2': { 'clr-w2': 20, 'clr-w1': 60, 'clr-root': 100 },
          '3': { 'clr-w2': 20, 'clr-w1': 150, 'clr-root': 300 },
        }),
      },
    })

    const project = k1.service.createProject({ name: 'clr-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'clr-t',
      preset_id: 'fake-claude-clear',
      root_name: 'clr-root',
    })
    const worker1 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'clr-w1',
      preset_id: 'fake-claude-clear',
    })
    const worker2 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'clr-w2',
      preset_id: 'fake-claude-clear',
    })
    const nodes = [root, worker1, worker2]
    for (const node of nodes) {
      await waitFor(() => k1.pty.getHistory(node).includes(`SESSION_READY[${node.name}]`))
      const id = extractSessionId(k1, node, 'SESSION_READY')
      await waitFor(() => k1.db.getNode(node.id)?.session_id === id)
    }

    writeFileSync(join(barrierDir, 'mtime'), String(Date.now()))
    for (const node of nodes) {
      k1.pty.writeInput(node.id, `seed turn for ${node.name}\r`)
    }
    for (const node of nodes) {
      await waitFor(() =>
        k1.pty.getHistory(node).includes(`ACK[${node.name}] seed turn for ${node.name}`)
      )
    }
    const preClearIds = new Map(nodes.map((n) => [n.id, k1.db.getNode(n.id)!.session_id!]))

    // Round 2: all three /clear transcripts land with the exact same mtime and no lineage.
    writeFileSync(join(barrierDir, 'mtime'), String(Date.now()))
    for (const node of nodes) {
      k1.pty.writeInput(node.id, '/clear\r')
    }
    const clearedIds = new Map<string, string>()
    for (const node of nodes) {
      await waitFor(() => k1.pty.getHistory(node).includes(`CLEARED[${node.name}]`))
      clearedIds.set(node.id, extractSessionId(k1, node, 'CLEARED'))
    }
    expect(new Set(clearedIds.values()).size).toBe(3)

    // Empty lineage-less /clear files must NOT be claimed by mtime coin-flip while peers wait.
    await sleep(400)
    for (const node of nodes) {
      k1.pty.flushSessionCapture(node.id)
      expect(k1.db.getNode(node.id)?.session_id).toBe(preClearIds.get(node.id))
    }

    // Round 3: concurrent distinct prompts land out of order (w2 first, root last).
    writeFileSync(join(barrierDir, 'mtime'), String(Date.now()))
    const postClearPrompts = new Map<string, string>([
      [root.id, 'post clear alpha ORCHID-7741'],
      [worker1.id, 'post clear bravo FALCON-2290'],
      [worker2.id, 'post clear charlie MAPLE-5518'],
    ])
    for (const node of nodes) {
      k1.pty.writeInput(node.id, `${postClearPrompts.get(node.id)}\r`)
    }
    for (const node of nodes) {
      await waitFor(() =>
        k1.pty.getHistory(node).includes(`ACK[${node.name}] ${postClearPrompts.get(node.id)}`)
      )
    }
    await waitFor(
      () => nodes.every((n) => k1.db.getNode(n.id)?.session_id === clearedIds.get(n.id)),
      10000,
      50,
      () =>
        nodes
          .map(
            (n) => `${n.name}: want=${clearedIds.get(n.id)} db=${k1.db.getNode(n.id)?.session_id}`
          )
          .join(' | ')
    )

    const slug = realpathSync(rootDir).replace(/[^a-zA-Z0-9]/g, '-')
    const transcriptDir = join(configDir, 'projects', slug)
    for (const node of nodes) {
      expect(k1.db.getNode(node.id)?.session_id).toBe(clearedIds.get(node.id))
      const content = readFileSync(join(transcriptDir, `${clearedIds.get(node.id)}.jsonl`), 'utf8')
      expect(content).toContain(postClearPrompts.get(node.id)!)
      for (const [otherId, otherPrompt] of postClearPrompts) {
        if (otherId !== node.id) expect(content).not.toContain(otherPrompt)
      }
    }
  }, 30000)

  it.skipIf(process.platform === 'win32')(
    'discovers wrapper-isolated Claude homes when launching via a custom wrapper startup_command',
    async () => {
      const home = makeDir('studio-wrap-home-')
      const rootDir = makeDir('studio-wrap-root-')
      const binDir = makeDir('studio-wrap-bin-')
      setEnv('AGENT_STUDIO_HOME', home)
      setEnv('HOME', home)
      const dbPath = join(home, 'studio.db')

      const wrapperHome = join(home, '.custom-harness', 'harnesses', 'claude', 'home', '.claude')
      mkdirSync(wrapperHome, { recursive: true })
      const wrapperPath = join(binDir, 'custom-harness')
      writeFileSync(
        wrapperPath,
        `#!/bin/sh\nexport CLAUDE_CONFIG_DIR="${wrapperHome}"\nexec "${process.execPath}" "${fixturePath}" "$@"\n`
      )
      chmodSync(wrapperPath, 0o755)

      const kernel = await bootKernel(dbPath, join(home, 'unused-claude'))
      const project = kernel.service.createProject({ name: 'wrap-p', root_dir: rootDir })
      const { root } = await kernel.service.createTask({
        project_id: project.id,
        name: 'wrap-t',
        preset_id: 'claude',
        startup_command: `"${wrapperPath}" -- claude`,
        root_name: 'wrapped-claude',
      })

      await waitFor(() => kernel.pty.getHistory(root).includes('SESSION_READY[wrapped-claude]'))
      const sessionId = extractSessionId(kernel, root, 'SESSION_READY')
      await waitFor(() => kernel.db.getNode(root.id)?.session_id === sessionId)
      expect(kernel.db.getNode(root.id)?.session_id).toBe(sessionId)
    },
    20000
  )
})
