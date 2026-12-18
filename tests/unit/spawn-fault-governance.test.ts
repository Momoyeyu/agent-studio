import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import {
  applyLocalServiceSpawnFault,
  formatSpawnFaultDetail,
  PtyLifecycle,
} from '../../src/kernel/pty-lifecycle.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import {
  buildSpawnEnv,
  PtyProcessSupervisor,
  withSpawnClassification,
} from '../../src/kernel/pty-process.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, ResolvedLaunch, SessionIssue } from '../../src/shared/types.ts'

const SID_A = '11111111-1111-4111-8111-111111111111'
const SID_B = '22222222-2222-4222-8222-222222222222'
const SANDBOX_PREFIXES = ['studio-fault-', 'as-spawnfault-']

const require = createRequire(import.meta.url)
const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')

const PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NO_PROXY',
] as const

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

const makeSandboxDir = (prefix = 'as-spawnfault-'): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const cleanupSandboxDir = (dir: string): void => {
  if (!existsSync(dir)) return
  const stat = lstatSync(dir)
  if (stat.isSymbolicLink()) {
    if (SANDBOX_PREFIXES.some((prefix) => dir.includes(`/${prefix}`))) unlinkSync(dir)
    return
  }
  const sandboxRoot = `${realpathSync(tmpdir())}/`
  const real = realpathSync.native(dir)
  if (
    SANDBOX_PREFIXES.some((prefix) => real.startsWith(`${sandboxRoot}${prefix}`)) &&
    real.length > sandboxRoot.length
  ) {
    rmSync(real, { recursive: true, force: true })
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const key of PROXY_KEYS) delete process.env[key]
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) cleanupSandboxDir(dir)
})

const createFakePty = () => {
  const dataListeners = new Set<(data: string) => void>()
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>()
  const disposeData = vi.fn()
  const disposeExit = vi.fn()
  const proc: IPty = {
    pid: -1,
    cols: 80,
    rows: 24,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: (listener) => {
      dataListeners.add(listener)
      return {
        dispose: () => {
          disposeData()
          dataListeners.delete(listener)
        },
      }
    },
    onExit: (listener) => {
      exitListeners.add(listener)
      return {
        dispose: () => {
          disposeExit()
          exitListeners.delete(listener)
        },
      }
    },
    resize: () => {},
    clear: () => {},
    write: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
  }
  return {
    proc,
    emitData: (text: string) => {
      for (const listener of [...dataListeners]) listener(text)
    },
    emitExit: (exitCode: number) => {
      for (const listener of [...exitListeners]) listener({ exitCode })
    },
    disposeData,
    disposeExit,
  }
}

const claudeLaunch: ResolvedLaunch = {
  command: 'claude',
  args: [],
  env: {},
  brand: 'claude',
  capabilities: null,
  freshSessionId: null,
}

describe('buildSpawnEnv loopback proxy hygiene', () => {
  it('strips inherited loopback proxies while preserving remote proxies and NO_PROXY', async () => {
    process.env.HTTP_PROXY = 'http://127.0.0.1:18080'
    process.env.https_proxy = 'socks5://[::1]:1080'
    process.env.ALL_PROXY = 'http://proxy.remote.example:8080'
    process.env.NO_PROXY = 'localhost,127.0.0.1'

    const env = await buildSpawnEnv({}, undefined)
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(env.https_proxy).toBeUndefined()
    expect(env.ALL_PROXY).toBe('http://proxy.remote.example:8080')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1')
  })

  it('preserves explicitly configured node or preset loopback proxies without TCP probing', async () => {
    process.env.HTTP_PROXY = 'http://proxy.remote.example:8080'
    const env = await buildSpawnEnv(
      { HTTP_PROXY: 'http://127.0.0.1:1' },
      { https_proxy: 'http://localhost:1' }
    )
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:1')
    expect(env.https_proxy).toBe('http://localhost:1')
  })
})

describe('spawn fault governance', () => {
  it('attaches spawnClassification to spawn errors and wraps non-Error throws', () => {
    const raw = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18765'), {
      code: 'ECONNREFUSED',
    })
    const wrapped = withSpawnClassification(raw)
    expect(wrapped).toBe(raw)
    expect(
      (wrapped as Error & { spawnClassification: { kind: string } }).spawnClassification.kind
    ).toBe('local_service')
    const wrappedString = withSpawnClassification('404 model_not_found: foo')
    expect(
      (wrappedString as Error & { spawnClassification: { kind: string } }).spawnClassification.kind
    ).toBe('model_or_config')
  })

  it('records session_issue=spawn_fault only for local_service faults and gates auto-restart until manual start', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-fault-'))
    tempDirs.push(rootDir)
    const db = new StudioDb(':memory:')
    try {
      const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
      vi.spyOn(pty, 'start').mockResolvedValue()
      const service = new StudioService(db, pty, {
        projects: () => {},
        tasks: () => {},
        nodes: () => {},
        presets: () => {},
      })
      const project = service.createProject({ name: 'faults', root_dir: rootDir })
      const { root } = await service.createTask({
        project_id: project.id,
        name: 'fault-task',
        preset_id: 'claude',
      })

      const fault = applyLocalServiceSpawnFault(
        db,
        root.id,
        'API Error: connect ECONNREFUSED 127.0.0.1:18765'
      )
      expect(fault.kind).toBe('local_service')
      const updated = db.getNode(root.id)
      expect(updated?.session_issue).toBe('spawn_fault')
      expect(updated?.session_issue_detail).toBe(formatSpawnFaultDetail(fault))
      expect(updated?.session_issue_detail).toContain(fault.message)
      expect(fault.recoveryHint).toBeTruthy()
      expect(updated?.session_issue_detail).toContain(fault.recoveryHint)

      const lifecycle = new PtyLifecycle()
      lifecycle.markSpawnFault(root.id)
      expect(lifecycle.hasSpawnFault(root.id)).toBe(true)
      expect(lifecycle.canAutoRestart(root.id)).toBe(false)

      const guard = lifecycle.beginStart(root.id)
      lifecycle.clear(root.id, guard.incarnation)
      expect(lifecycle.canAutoRestart(root.id)).toBe(true)
      lifecycle.markSpawnFault(root.id)
      lifecycle.clear(root.id)
      expect(lifecycle.canAutoRestart(root.id)).toBe(false)

      lifecycle.beginStart(root.id)
      expect(lifecycle.hasSpawnFault(root.id)).toBe(false)
      expect(lifecycle.canAutoRestart(root.id)).toBe(true)
      lifecycle.beginShutdown()
      expect(lifecycle.canAutoRestart(root.id)).toBe(false)

      const beforeNonLocal = db.getNode(root.id)
      const configFault = applyLocalServiceSpawnFault(db, root.id, {
        status: 404,
        code: 'model_not_found',
      })
      expect(configFault.kind).toBe('model_or_config')
      const afterNonLocal = db.getNode(root.id)
      expect(afterNonLocal?.session_issue).toBe(beforeNonLocal?.session_issue)
      expect(afterNonLocal?.session_issue_detail).toBe(beforeNonLocal?.session_issue_detail)
    } finally {
      db.close()
    }
  })

  it('classifies synchronous pty.spawn failures and reports early local_service exits within the fault window', async () => {
    vi.useFakeTimers()
    const onSpawnFault = vi.fn()
    const supervisor = new PtyProcessSupervisor({ onSpawnFault, faultWindowMs: 10_000 })

    vi.spyOn(nodePty, 'spawn').mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn ECONNREFUSED 127.0.0.1:18765'), {
        code: 'ECONNREFUSED',
      })
    })
    await expect(
      supervisor.spawn({
        nodeId: 'n-spawn-fail',
        launch: claudeLaunch,
        startupCommand: null,
        cwd: '/tmp',
        env: {},
        cols: 80,
        rows: 24,
      })
    ).rejects.toMatchObject({ spawnClassification: { kind: 'local_service' } })

    const fake = createFakePty()
    vi.spyOn(nodePty, 'spawn').mockReturnValueOnce(fake.proc)
    await supervisor.spawn({
      nodeId: 'n-early-exit',
      launch: claudeLaunch,
      startupCommand: null,
      cwd: '/tmp',
      env: {},
      cols: 80,
      rows: 24,
    })
    vi.advanceTimersByTime(1500)
    fake.emitData('\u001b[31mAPI Error:\u001b[0m connect ECONNREFUSED 127.0.0.1:18765\r\n')
    fake.emitExit(1)
    expect(onSpawnFault).toHaveBeenCalledTimes(1)
    expect(onSpawnFault).toHaveBeenCalledWith(
      'n-early-exit',
      expect.objectContaining({ kind: 'local_service', retryable: false })
    )
    expect(fake.disposeData).toHaveBeenCalled()
    expect(fake.disposeExit).toHaveBeenCalled()
  })

  it('ignores clean exits, non-local config errors, and exits after the early fault window', async () => {
    vi.useFakeTimers()
    const onSpawnFault = vi.fn()
    const supervisor = new PtyProcessSupervisor({ onSpawnFault, faultWindowMs: 5_000 })
    const spawnSpy = vi.spyOn(nodePty, 'spawn')

    const cases = [
      { output: 'connect ECONNREFUSED 127.0.0.1:18765', exitCode: 0, advanceMs: 100 },
      { output: 'Error: 404 model_not_found: custom-model', exitCode: 1, advanceMs: 100 },
      { output: 'connect ECONNREFUSED 127.0.0.1:18765', exitCode: 1, advanceMs: 6_000 },
    ]
    for (const item of cases) {
      const fake = createFakePty()
      spawnSpy.mockReturnValueOnce(fake.proc)
      await supervisor.spawn({
        nodeId: 'n-other',
        launch: claudeLaunch,
        startupCommand: null,
        cwd: '/tmp',
        env: {},
        cols: 80,
        rows: 24,
      })
      fake.emitData(item.output)
      vi.advanceTimersByTime(item.advanceMs)
      fake.emitExit(item.exitCode)
    }
    expect(onSpawnFault).not.toHaveBeenCalled()
  })
})

const setupClaimNode = (sessionId: string | null = null) => {
  const cwd = makeSandboxDir()
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const project = db.createProject({ name: 'claim', root_dir: cwd })
  const now = Date.now()
  const node: AgentNode = {
    id: 'n-claim',
    task_id: '33333333-3333-4333-8333-333333333333',
    parent_id: null,
    name: 'leader',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'stopped',
    session_id: sessionId,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: node.task_id,
      project_id: project.id,
      name: 'claim-task',
      root_node_id: node.id,
      created_at: now,
      updated_at: now,
    },
    node,
    'secret-claim'
  )
  db.updateNode(node.id, { session_id: sessionId, status: 'exited', exit_code: 1 })
  return { db, node }
}

describe('claimNodeSession spawn_fault preservation', () => {
  it('① preserves spawn_fault and detail on changed=false and changed=true without rewriting same-sid rows', () => {
    const { db, node } = setupClaimNode(SID_A)
    const detail = 'connect ECONNREFUSED 127.0.0.1:18765\nCheck that the local daemon is running.'
    const lastChanges = () => Number((db.prepare('SELECT changes() AS n').get() as { n: number }).n)
    const updateChanges: number[] = []

    db.updateNode(node.id, { session_issue: 'spawn_fault', session_issue_detail: detail })
    expect(claimNodeSession(db, node.id, SID_A)).toEqual({ ok: true, changed: false })
    updateChanges.push(lastChanges())
    expect(db.getNode(node.id)).toMatchObject({
      session_id: SID_A,
      session_issue: 'spawn_fault',
      session_issue_detail: detail,
    })

    expect(claimNodeSession(db, node.id, SID_B)).toEqual({ ok: true, changed: true })
    updateChanges.push(lastChanges())
    expect(db.getNode(node.id)).toMatchObject({
      session_id: SID_B,
      session_issue: 'spawn_fault',
      session_issue_detail: detail,
    })
    expect(updateChanges).toEqual([0, 1])
  })

  it('② still clears owner_conflict, missing_transcript, and orphan details on both branches', () => {
    const { db, node } = setupClaimNode(SID_A)
    const issues: SessionIssue[] = ['owner_conflict', 'missing_transcript']
    for (const issue of issues) {
      const detail = `detail-${issue}`
      db.updateNode(node.id, {
        session_id: SID_A,
        session_issue: issue,
        session_issue_detail: detail,
      })
      expect(claimNodeSession(db, node.id, SID_A)).toEqual({ ok: true, changed: false })
      expect(db.getNode(node.id)).toMatchObject({
        session_issue: null,
        session_issue_detail: null,
      })

      db.updateNode(node.id, {
        session_id: SID_A,
        session_issue: issue,
        session_issue_detail: detail,
      })
      expect(claimNodeSession(db, node.id, SID_B)).toEqual({ ok: true, changed: true })
      expect(db.getNode(node.id)).toMatchObject({
        session_id: SID_B,
        session_issue: null,
        session_issue_detail: null,
      })
    }
    db.updateNode(node.id, {
      session_id: SID_A,
      session_issue: null,
      session_issue_detail: 'orphan-detail',
    })
    expect(claimNodeSession(db, node.id, SID_A)).toEqual({ ok: true, changed: false })
    expect(db.getNode(node.id)).toMatchObject({
      session_issue: null,
      session_issue_detail: null,
    })
  })

  it.each([
    { label: 'changed=false (same sid)', initialSid: SID_A, nextSid: SID_A, switchSignal: false },
    { label: 'changed=true (new sid)', initialSid: SID_A, nextSid: SID_B, switchSignal: true },
  ])('③④ keeps spawn_fault after early local_service exit flush ($label) until explicit start clears it', async ({
    initialSid,
    nextSid,
    switchSignal,
  }) => {
    const cwd = makeSandboxDir('as-spawnfault-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', makeSandboxDir('as-spawnfault-home-'))
    const configDir = makeSandboxDir('as-spawnfault-claude-')
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
    const transcriptDir = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(transcriptDir, { recursive: true })
    const writeTranscript = (sid: string) =>
      writeFileSync(
        join(transcriptDir, `${sid}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          cwd,
          sessionId: sid,
          uuid: sid,
          parentUuid: null,
          message: { role: 'user', content: 'hello' },
        })}\n`
      )
    writeTranscript(initialSid)

    const first = createFakePty()
    const second = createFakePty()
    const spawnSpy = vi
      .spyOn(nodePty, 'spawn')
      .mockImplementation(() => {
        throw new Error('unexpected PTY spawn in unit test')
      })
      .mockReturnValueOnce(first.proc)
      .mockReturnValueOnce(second.proc)

    const db = new StudioDb(':memory:')
    openDbs.push(db)
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const project = service.createProject({ name: 'early-exit', root_dir: cwd })
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'early-exit-task',
      preset_id: 'claude',
      session_id: initialSid,
    })
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(pty.isLive(root.id)).toBe(true)

    if (switchSignal) {
      const live = (pty as unknown as { liveNodes: Map<string, { nodeId: string }> }).liveNodes.get(
        root.id
      )
      const arbiter = (
        pty as unknown as {
          sessions: { noteSessionSwitchSignal(entry: unknown): void }
        }
      ).sessions
      if (live) arbiter.noteSessionSwitchSignal(live)
    }
    writeTranscript(nextSid)
    first.emitData('API Error: connect ECONNREFUSED 127.0.0.1:18765\r\n')
    first.emitExit(1)

    const afterExit = db.getNode(root.id)
    expect(pty.isLive(root.id)).toBe(false)
    expect(afterExit).toMatchObject({
      status: 'exited',
      exit_code: 1,
      session_id: nextSid,
      session_issue: 'spawn_fault',
    })
    expect(afterExit?.session_issue_detail).toContain('ECONNREFUSED')
    expect(pty.lifecycle.canAutoRestart(root.id)).toBe(false)

    const restarted = await service.startNode(task.id, root.id)
    expect(restarted).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(pty.lifecycle.canAutoRestart(root.id)).toBe(true)
    expect(spawnSpy).toHaveBeenCalledTimes(2)
    expect(pty.isLive(root.id)).toBe(true)
    second.emitExit(0)
  })
})

describe('spawn_fault explicit recovery and session_issue gate', () => {
  const setupService = async () => {
    const cwd = makeSandboxDir('as-spawnfault-cwd-')
    vi.stubEnv('AGENT_STUDIO_HOME', makeSandboxDir('as-spawnfault-home-'))
    const configDir = makeSandboxDir('as-spawnfault-claude-')
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir)
    const transcriptDir = join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(transcriptDir, { recursive: true })
    const writeTranscript = (sid: string) =>
      writeFileSync(
        join(transcriptDir, `${sid}.jsonl`),
        `${JSON.stringify({
          type: 'user',
          cwd,
          sessionId: sid,
          uuid: sid,
          parentUuid: null,
          message: { role: 'user', content: 'hello' },
        })}\n`
      )
    const spawnSpy = vi.spyOn(nodePty, 'spawn').mockImplementation(() => {
      throw new Error('unexpected PTY spawn in unit test')
    })
    const onNodesChanged = vi.fn()
    const db = new StudioDb(':memory:')
    openDbs.push(db)
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged }, () => ({}))
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const project = service.createProject({ name: 'recovery', root_dir: cwd })
    return { db, pty, service, project, spawnSpy, onNodesChanged, writeTranscript, transcriptDir }
  }

  const recordEarlyFault = (proc: ReturnType<typeof createFakePty>) => {
    proc.emitData('API Error: connect ECONNREFUSED 127.0.0.1:18765\r\n')
    proc.emitExit(1)
  }

  it('clears spawn_fault after a successful explicit start and restores it on a renewed early fault', async () => {
    const { db, pty, service, project, spawnSpy, onNodesChanged } = await setupService()
    const first = createFakePty()
    const second = createFakePty()
    spawnSpy.mockReturnValueOnce(first.proc)
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'retry-task',
      preset_id: 'claude',
    })
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(pty.isLive(root.id)).toBe(true)

    recordEarlyFault(first)
    expect(pty.isLive(root.id)).toBe(false)
    expect(db.getNode(root.id)).toMatchObject({
      status: 'exited',
      exit_code: 1,
      session_issue: 'spawn_fault',
    })
    expect(db.getNode(root.id)?.session_issue_detail).toContain('ECONNREFUSED')
    expect(pty.lifecycle.canAutoRestart(root.id)).toBe(false)

    spawnSpy.mockReturnValueOnce(second.proc)
    onNodesChanged.mockClear()
    const retried = await service.startNode(task.id, root.id)
    expect(retried).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(pty.isLive(root.id)).toBe(true)
    expect(spawnSpy).toHaveBeenCalledTimes(2)
    expect(onNodesChanged).toHaveBeenCalledWith(task.id)

    onNodesChanged.mockClear()
    recordEarlyFault(second)
    expect(pty.isLive(root.id)).toBe(false)
    expect(db.getNode(root.id)).toMatchObject({
      status: 'exited',
      exit_code: 1,
      session_issue: 'spawn_fault',
    })
    expect(db.getNode(root.id)?.session_issue_detail).toContain('ECONNREFUSED')
    expect(pty.lifecycle.canAutoRestart(root.id)).toBe(false)
    expect(onNodesChanged).toHaveBeenCalledWith(task.id)
  })

  it('keeps spawn_fault when startNode and restartNode fail to spawn, and clears it after a later restart', async () => {
    const { db, pty, service, project, spawnSpy } = await setupService()
    const first = createFakePty()
    spawnSpy.mockReturnValueOnce(first.proc)
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'fail-retry-task',
      preset_id: 'claude',
    })
    recordEarlyFault(first)
    const detail = db.getNode(root.id)?.session_issue_detail
    expect(db.getNode(root.id)?.session_issue).toBe('spawn_fault')
    expect(detail).toContain('ECONNREFUSED')

    spawnSpy.mockImplementationOnce(() => {
      throw new Error('spawn EACCES')
    })
    const failedStart = await service.startNode(task.id, root.id)
    expect(failedStart).toMatchObject({
      status: 'exited',
      exit_code: -1,
      session_issue: 'spawn_fault',
      session_issue_detail: detail,
    })
    expect(pty.isLive(root.id)).toBe(false)

    spawnSpy.mockImplementationOnce(() => {
      throw new Error('spawn EACCES')
    })
    await expect(service.restartNode(task.id, root.id)).rejects.toThrow('spawn EACCES')
    expect(db.getNode(root.id)).toMatchObject({
      session_issue: 'spawn_fault',
      session_issue_detail: detail,
    })
    expect(pty.isLive(root.id)).toBe(false)

    const third = createFakePty()
    spawnSpy.mockReturnValueOnce(third.proc)
    const restarted = await service.restartNode(task.id, root.id)
    expect(restarted).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(pty.isLive(root.id)).toBe(true)
    expect(spawnSpy).toHaveBeenCalledTimes(4)
    third.emitExit(0)
  })

  it('setNodeSession(null) clears spawn_fault immediately and launches a fresh session', async () => {
    const { db, pty, service, project, spawnSpy } = await setupService()
    const first = createFakePty()
    spawnSpy.mockReturnValueOnce(first.proc)
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'fresh-session-task',
      preset_id: 'claude',
    })
    recordEarlyFault(first)
    expect(db.getNode(root.id)?.session_issue).toBe('spawn_fault')

    const second = createFakePty()
    spawnSpy.mockReturnValueOnce(second.proc)
    const updated = await service.setNodeSession(task.id, root.id, null, true)
    expect(updated).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(pty.isLive(root.id)).toBe(true)
    const args = (spawnSpy.mock.calls.at(-1)?.[1] ?? []) as string[]
    expect(args).toContain('--session-id')
    expect(args).not.toContain('--resume')
    second.emitExit(0)
  })

  it('blocks a materialized missing transcript and clears it after the transcript is restored', async () => {
    const { pty, service, project, spawnSpy, writeTranscript, transcriptDir } = await setupService()
    writeTranscript(SID_A)
    const first = createFakePty()
    spawnSpy.mockReturnValueOnce(first.proc)
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'missing-transcript-task',
      preset_id: 'claude',
      session_id: SID_A,
    })
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(pty.isLive(root.id)).toBe(true)
    const firstArgs = (spawnSpy.mock.calls[0]?.[1] ?? []) as string[]
    expect(firstArgs).toEqual(expect.arrayContaining(['--resume', SID_A]))
    first.emitExit(0)
    expect(pty.isLive(root.id)).toBe(false)

    rmSync(join(transcriptDir, `${SID_A}.jsonl`))
    const blocked = await service.startNode(task.id, root.id)
    expect(blocked).toMatchObject({
      status: 'stopped',
      session_id: SID_A,
      session_issue: 'missing_transcript',
    })
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    expect(pty.isLive(root.id)).toBe(false)

    writeTranscript(SID_A)
    const second = createFakePty()
    spawnSpy.mockReturnValueOnce(second.proc)
    const retried = await service.startNode(task.id, root.id)
    expect(retried).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(spawnSpy).toHaveBeenCalledTimes(2)
    expect(pty.isLive(root.id)).toBe(true)
    const retryArgs = (spawnSpy.mock.calls[1]?.[1] ?? []) as string[]
    expect(retryArgs).toEqual(expect.arrayContaining(['--resume', SID_A]))
    second.emitExit(0)
  })
})
