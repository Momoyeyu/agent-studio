import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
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
import type { ResolvedLaunch } from '../../src/shared/types.ts'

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

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const key of PROXY_KEYS) delete process.env[key]
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createFakePty = () => {
  let dataListener: ((data: string) => void) | undefined
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined
  const disposeData = vi.fn(() => {
    dataListener = undefined
  })
  const disposeExit = vi.fn(() => {
    exitListener = undefined
  })
  const proc: IPty = {
    pid: 4242,
    cols: 80,
    rows: 24,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: (listener) => {
      dataListener = listener
      return { dispose: disposeData }
    },
    onExit: (listener) => {
      exitListener = listener
      return { dispose: disposeExit }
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
    emitData: (text: string) => dataListener?.(text),
    emitExit: (exitCode: number) => exitListener?.({ exitCode }),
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
