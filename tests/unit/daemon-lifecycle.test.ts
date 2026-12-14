import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DaemonController,
  daemonLogPath,
  daemonRegistrationPath,
  isDaemonMode,
  removeOwnedDaemonRegistration,
} from '../../src/kernel/daemon-state.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import type { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { RecoveryManager } from '../../src/kernel/recovery.ts'
import {
  discoverRunningDaemon,
  probeDaemonHealth,
  readDaemonRegistration,
} from '../../src/main/daemon-discovery.ts'
import {
  type DaemonStatus,
  KERNEL_PROTOCOL_VERSION,
  type KernelHealth,
} from '../../src/shared/daemon.ts'
import type { AgentNode, RecoveryEntry } from '../../src/shared/types.ts'

vi.mock('../../src/kernel/daemon-state.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/kernel/daemon-state.ts')>()
  return { ...actual, redirectDaemonLogs: vi.fn() }
})

const tempDirs: string[] = []
const dbs: StudioDb[] = []
const controllers: DaemonController[] = []
const servers: Server[] = []

const makeSandbox = () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-daemon-unit-'))
  tempDirs.push(root)
  const dbPath = join(root, 'studio.db')
  return { root, dbPath, regPath: daemonRegistrationPath(dbPath) }
}

const sampleRegistration = (
  dbPath: string,
  url: string,
  overrides: Record<string, unknown> = {}
) => ({
  pid: process.pid,
  url,
  token: 'unit-test-token',
  protocol_version: KERNEL_PROTOCOL_VERSION,
  app_version: '0.6.3',
  db_path: resolve(dbPath),
  started_at: Date.now(),
  heartbeat_at: Date.now(),
  ...overrides,
})

const startStubDaemon = async (health: () => KernelHealth, onShutdown?: (auth: string) => void) => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(health()))
      return
    }
    if (req.method === 'POST' && req.url === '/rpc/shutdown') {
      const auth = String(req.headers.authorization ?? '')
      requests.push(auth)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: { ok: true } }))
      onShutdown?.(auth)
      return
    }
    res.writeHead(404)
    res.end()
  })
  servers.push(server)
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, requests }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const controller of controllers.splice(0)) controller.close()
  for (const server of servers.splice(0)) server.close()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('daemon mode & registration paths', () => {
  it('detects daemon mode only from --daemon or AGENT_STUDIO_DAEMON=1', () => {
    expect(isDaemonMode(['node', 'kernel', '--daemon'], {})).toBe(true)
    expect(isDaemonMode(['node', 'kernel'], { AGENT_STUDIO_DAEMON: '1' })).toBe(true)
    expect(isDaemonMode(['node', 'kernel'], {})).toBe(false)
    expect(isDaemonMode(['node', 'kernel'], { AGENT_STUDIO_DAEMON: '0' })).toBe(false)
    expect(isDaemonMode(['node', 'kernel'], { AGENT_STUDIO_DAEMON: '' })).toBe(false)
  })

  it('places registration and log files beside the resolved database path', () => {
    const dbPath = join(tmpdir(), 'studio-daemon-path', 'studio.db')
    expect(daemonRegistrationPath(dbPath)).toBe(
      join(dirname(resolve(dbPath)), 'kernel-daemon.json')
    )
    expect(daemonLogPath(dbPath)).toBe(join(dirname(resolve(dbPath)), 'kernel-daemon.log'))
  })
})

const setupController = () => {
  const { dbPath, regPath } = makeSandbox()
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const now = Date.now()
  const project = db.createProject({ name: 'p', root_dir: '/tmp/daemon-proj' })
  const root: AgentNode = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: '/tmp/daemon-proj',
    status: 'running',
    session_id: 'sess-root',
    sort_order: 0,
    unread_count: 0,
    last_active_at: now,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: 't-1',
      project_id: project.id,
      name: 't',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'auth'
  )
  const workers = (['starting', 'stopped'] as const).map(
    (status, i) =>
      db.createNode({
        id: `n-worker-${i}`,
        task_id: 't-1',
        parent_id: root.id,
        name: `worker-${i}`,
        role: 'worker',
        emoji: null,
        preset_id: 'claude',
        model: null,
        mode: 'default',
        startup_command: null,
        cwd: '/tmp/daemon-proj',
        status,
        session_id: `sess-worker-${i}`,
        last_active_at: null,
        exit_code: null,
      }).node
  )
  const states = ['pending', 'starting', 'continuing'] as const
  const entries: RecoveryEntry[] = [root, ...workers].map((node, i) => ({
    node_id: node.id,
    task_id: 't-1',
    project_id: project.id,
    node_name: node.name,
    source: 'shutdown',
    was_status: 'running',
    needs_continue: true,
    had_interaction: false,
    session_id: node.session_id,
    priority: 100 - i,
    state: states[i]!,
    error: null,
    captured_at: now,
    continued_at: null,
    updated_at: now,
  }))
  db.replaceRecoveryEntries(entries)

  const calls = {
    stopAllGraceful: [] as boolean[],
    cancel: 0,
    shutdown: 0,
    detach: 0,
    nodesChanged: [] as string[],
  }
  const statuses: DaemonStatus[] = []
  const liveIds = new Set([root.id])
  const pty = {
    isLive: (id: string) => liveIds.has(id),
    stopAll: async (opts?: { graceful?: boolean }) => {
      calls.stopAllGraceful.push(Boolean(opts?.graceful))
      liveIds.clear()
    },
  } as unknown as PtyManager
  const recovery = {
    cancel: () => {
      calls.cancel += 1
      return {} as never
    },
  } as unknown as RecoveryManager
  const controller = new DaemonController({
    db,
    pty,
    recovery,
    dbPath,
    appVersion: '0.6.3',
    broadcast: (s) => statuses.push(s),
    onNodesChanged: (taskId) => calls.nodesChanged.push(taskId),
    onDetach: () => {
      calls.detach += 1
    },
    requestShutdown: () => {
      calls.shutdown += 1
    },
  })
  controllers.push(controller)
  return { db, dbPath, regPath, calls, statuses, controller, root, workers }
}

describe('DaemonController registration, heartbeat & lifecycle', () => {
  it('writes a 0600 registration, refreshes heartbeat every 5s, and removes it on close', () => {
    vi.useFakeTimers()
    const { dbPath, regPath, controller } = setupController()
    controller.register('http://127.0.0.1:12345', 'secret-token')

    const parsed = JSON.parse(readFileSync(regPath, 'utf8'))
    expect(parsed).toMatchObject({
      pid: process.pid,
      url: 'http://127.0.0.1:12345',
      token: 'secret-token',
      protocol_version: KERNEL_PROTOCOL_VERSION,
      app_version: '0.6.3',
      db_path: resolve(dbPath),
    })
    expect(readDaemonRegistration(regPath)?.url).toBe('http://127.0.0.1:12345')
    if (process.platform !== 'win32') {
      expect(statSync(regPath).mode & 0o777).toBe(0o600)
    }

    vi.advanceTimersByTime(4000)
    expect(JSON.parse(readFileSync(regPath, 'utf8')).heartbeat_at).toBe(parsed.heartbeat_at)
    vi.advanceTimersByTime(1100)
    expect(JSON.parse(readFileSync(regPath, 'utf8')).heartbeat_at).toBeGreaterThan(
      parsed.heartbeat_at
    )

    controller.close()
    expect(existsSync(regPath)).toBe(false)
  })

  it('never deletes a registration file owned by another pid', () => {
    const { regPath } = makeSandbox()
    writeFileSync(
      regPath,
      JSON.stringify(sampleRegistration(regPath, 'http://127.0.0.1:1', { pid: 999999 }))
    )
    removeOwnedDaemonRegistration(regPath)
    expect(existsSync(regPath)).toBe(true)

    const { regPath: ownRegPath, controller } = setupController()
    controller.register('http://127.0.0.1:12345', 'secret-token')
    writeFileSync(
      ownRegPath,
      JSON.stringify(sampleRegistration(ownRegPath, 'http://127.0.0.1:2', { pid: 999999 }))
    )
    controller.close()
    expect(existsSync(ownRegPath)).toBe(true)
  })

  it('tracks attach/detach state and active agent counts in health() and status()', () => {
    const { calls, statuses, controller } = setupController()
    expect(controller.health()).toMatchObject({
      ok: true,
      protocol_version: KERNEL_PROTOCOL_VERSION,
      pid: process.pid,
      attached: false,
    })
    const attached = controller.attach()
    expect(attached).toMatchObject({ running: true, attached: true, active_agents: 2 })
    expect(controller.health().attached).toBe(true)

    expect(controller.detach()).toEqual({ ok: true })
    expect(controller.status().attached).toBe(false)
    expect(calls.detach).toBe(1)
    expect(statuses.map((s) => s.attached)).toEqual([true, false])
  })

  it('stopAllAgents while attached cancels recovery, stops nodes, and clears pending recovery entries', async () => {
    const { db, calls, statuses, controller, root, workers } = setupController()
    controller.attach()
    expect(db.listRecoveryEntries().map((e) => e.state)).toEqual([
      'pending',
      'starting',
      'continuing',
    ])

    const result = await controller.stopAllAgents()
    expect(result).toEqual({ stopped: 2 })
    expect(calls.cancel).toBe(1)
    expect(calls.stopAllGraceful).toEqual([true])
    expect(db.listRecoveryEntries()).toEqual([])
    expect(db.getNode(root.id)?.status).toBe('stopped')
    expect(db.getNode(workers[0]?.id ?? '')?.status).toBe('stopped')
    expect(calls.nodesChanged).toEqual(['t-1'])
    expect(statuses.at(-1)).toMatchObject({ attached: true, active_agents: 0 })
    expect(calls.shutdown).toBe(0)
  })

  it('stopAllAgents while detached requests shutdown shortly after replying', async () => {
    vi.useFakeTimers()
    const { calls, controller } = setupController()
    await controller.stopAllAgents()
    expect(calls.shutdown).toBe(0)
    vi.advanceTimersByTime(20)
    expect(calls.shutdown).toBe(0)
    vi.advanceTimersByTime(10)
    expect(calls.shutdown).toBe(1)
  })
})

const mockPidProbe = (livePids: Set<number>) =>
  vi.spyOn(process, 'kill').mockImplementation(((
    ...[pid, sig]: Parameters<typeof process.kill>
  ) => {
    if (livePids.has(pid) && (sig === 0 || sig === undefined)) return true
    if (sig === 0 || sig === undefined) {
      const err = new Error('ESRCH') as NodeJS.ErrnoException
      err.code = 'ESRCH'
      throw err
    }
    throw new Error(`Unexpected process.kill(${pid}, ${String(sig)})`)
  }) as typeof process.kill)

describe('daemon registration validation & protocol comparison', () => {
  it('readDaemonRegistration rejects non-loopback urls, invalid pids, and missing fields', () => {
    const { regPath, dbPath } = makeSandbox()
    const valid = sampleRegistration(dbPath, 'http://127.0.0.1:12345')
    const invalidCases: Record<string, unknown>[] = [
      { ...valid, pid: 1.5 },
      { ...valid, pid: -1 },
      { ...valid, url: 'http://example.com:1234' },
      { ...valid, token: '' },
      { ...valid, protocol_version: '1' },
    ]
    for (const candidate of invalidCases) {
      writeFileSync(regPath, JSON.stringify(candidate))
      expect(readDaemonRegistration(regPath)).toBeNull()
    }
    writeFileSync(regPath, JSON.stringify(valid))
    expect(readDaemonRegistration(regPath)).toMatchObject({ pid: process.pid, url: valid.url })
  })

  it('probeDaemonHealth returns null on unreachable urls and parses valid /healthz', async () => {
    expect(await probeDaemonHealth('http://127.0.0.1:1', 300)).toBeNull()
    const stub = await startStubDaemon(() => ({
      ok: true,
      pid: 4242,
      protocol_version: KERNEL_PROTOCOL_VERSION,
      app_version: '0.6.3',
      attached: false,
    }))
    expect(await probeDaemonHealth(stub.url)).toMatchObject({ ok: true, pid: 4242 })
  })

  it.each([
    KERNEL_PROTOCOL_VERSION - 1,
    KERNEL_PROTOCOL_VERSION + 1,
  ])('discoverRunningDaemon gracefully stops a daemon advertising protocol_version=%i and removes its registration', async (protocolVersion) => {
    const { dbPath, regPath } = makeSandbox()
    const fakePid = 987654
    const livePids = new Set([fakePid])
    const killSpy = mockPidProbe(livePids)
    const stub = await startStubDaemon(
      () => ({
        ok: true,
        pid: fakePid,
        protocol_version: protocolVersion,
        app_version: '0.6.2',
        attached: false,
      }),
      () => {
        livePids.clear()
      }
    )
    writeFileSync(regPath, JSON.stringify(sampleRegistration(dbPath, stub.url, { pid: fakePid })))

    expect(await discoverRunningDaemon(dbPath)).toBeNull()
    expect(stub.requests).toEqual(['Bearer unit-test-token'])
    expect(killSpy.mock.calls.every(([, sig]) => sig === 0 || sig === undefined)).toBe(true)
    expect(existsSync(regPath)).toBe(false)
  })

  it('never signals a daemon whose /healthz reports a different pid than the registration', async () => {
    const { dbPath, regPath } = makeSandbox()
    const regPid = 987655
    const killSpy = mockPidProbe(new Set([regPid]))
    const stub = await startStubDaemon(() => ({
      ok: true,
      pid: regPid + 1,
      protocol_version: KERNEL_PROTOCOL_VERSION,
      app_version: '0.6.3',
      attached: false,
    }))
    writeFileSync(regPath, JSON.stringify(sampleRegistration(dbPath, stub.url, { pid: regPid })))

    expect(await discoverRunningDaemon(dbPath)).toBeNull()
    expect(stub.requests).toEqual([])
    expect(killSpy.mock.calls.every(([, sig]) => sig === 0 || sig === undefined)).toBe(true)
  })
})
