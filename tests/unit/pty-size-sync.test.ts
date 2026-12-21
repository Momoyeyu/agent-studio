import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
import * as launchPreflight from '../../src/kernel/session-resume-guard.ts'
import type { AgentNode } from '../../src/shared/types.ts'

interface FakeProc {
  pid: number
  cols: number
  rows: number
  resize: ReturnType<typeof vi.fn>
  write: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  onData: ReturnType<typeof vi.fn>
  onExit: ReturnType<typeof vi.fn>
}

const dirs: string[] = []
const dbs: StudioDb[] = []
const managers: PtyManager[] = []

const createFakeProc = (): FakeProc => {
  const proc: FakeProc = {
    pid: process.pid,
    cols: 0,
    rows: 0,
    resize: vi.fn((cols: number, rows: number) => {
      proc.cols = cols
      proc.rows = rows
    }),
    write: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(() => ({ dispose: () => {} })),
    onExit: vi.fn(() => ({ dispose: () => {} })),
  }
  return proc
}

const seedRootNode = (db: StudioDb, cwd: string): AgentNode => {
  const project = db.createProject({ name: 'size-sync', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 'n-size',
    task_id: 't-size',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'stopped',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(
    {
      id: 't-size',
      project_id: project.id,
      name: 't-size',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'node-token'
  )
  return root
}

const createFixture = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'studio-pty-size-'))
  dirs.push(cwd)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const onTerminalResize = vi.fn()
  const pty = new PtyManager(
    db,
    { onTerminal: () => {}, onNodesChanged: () => {}, onTerminalResize },
    () => ({})
  )
  managers.push(pty)
  const node = seedRootNode(db, cwd)
  return { db, pty, node, onTerminalResize }
}

describe('PtyManager size reconciliation', () => {
  beforeEach(() => {
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue()
    vi.spyOn(PtyProcessSupervisor.prototype, 'killOrphan').mockImplementation(async () => {})
  })

  afterEach(async () => {
    for (const pty of managers.splice(0)) await pty.stopAll()
    for (const db of dbs.splice(0)) db.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('applies a resize that arrives while spawn is in flight once the live node registers', async () => {
    const { pty, node } = createFixture()
    const buildLaunch = vi.spyOn(launchPreflight, 'buildLaunchWithTranscriptGuard')
    pty.resize(node.id, 100, 30)

    let releaseSpawn: () => void = () => {}
    const proc = createFakeProc()
    let notifySpawnStarted: () => void = () => {}
    const spawnStarted = new Promise<void>((resolve) => {
      notifySpawnStarted = resolve
    })
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async (input) => {
      proc.cols = input.cols
      proc.rows = input.rows
      notifySpawnStarted()
      await new Promise<void>((resolve) => {
        releaseSpawn = resolve
      })
      return proc as unknown as IPty
    })

    const starting = pty.start(node.id)
    await spawnStarted
    expect(proc.cols).toBe(100)
    pty.resize(node.id, 164, 44)
    expect(proc.resize).not.toHaveBeenCalled()

    releaseSpawn()
    await starting
    expect(buildLaunch).toHaveBeenCalledTimes(1)

    const liveNode = pty.liveNodes.get(node.id)
    expect(proc.resize).toHaveBeenCalledWith(164, 44)
    expect(liveNode?.cols).toBe(164)
    expect(liveNode?.rows).toBe(44)
    expect(liveNode?.headless.cols).toBe(164)
  })

  it('rebuilds against the current node after waiting for the real same-cwd startup lock', async () => {
    const { db, pty, node } = createFixture()
    db.updateNode(node.id, { preset_id: 'codex', model: 'before-lock' })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const holder = pty.sessions.withSameCwdStartupLock('holder', node.cwd, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const buildLaunch = vi.spyOn(launchPreflight, 'buildLaunchWithTranscriptGuard')
    const spawn = vi
      .spyOn(PtyProcessSupervisor.prototype, 'spawn')
      .mockResolvedValue(createFakeProc() as unknown as IPty)
    const starting = pty.start(node.id)
    try {
      await vi.waitFor(() => expect(buildLaunch).toHaveBeenCalledTimes(1))
      expect(spawn).not.toHaveBeenCalled()
      db.updateNode(node.id, { model: 'after-lock' })
    } finally {
      release.resolve()
      await Promise.all([holder, starting])
    }
    expect(buildLaunch).toHaveBeenCalledTimes(2)
    expect(spawn.mock.lastCall?.[0].launch.args).toContain('after-lock')
    expect(spawn.mock.lastCall?.[0].launch.args).not.toContain('before-lock')
  })

  it('reconciles a reused running PTY with the latest recorded node size', async () => {
    const { pty, node } = createFixture()
    const proc = createFakeProc()
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async (input) => {
      proc.cols = input.cols
      proc.rows = input.rows
      return proc as unknown as IPty
    })

    pty.resize(node.id, 100, 30)
    await pty.start(node.id)
    pty.resize(node.id, 150, 40)
    // Simulate the PTY drifting out of sync (e.g. missed resize while detached).
    const liveNode = pty.liveNodes.get(node.id)
    expect(liveNode).toBeDefined()
    if (!liveNode) return
    liveNode.cols = 100
    liveNode.rows = 30
    proc.cols = 100
    proc.rows = 30
    proc.resize.mockClear()

    await pty.start(node.id)

    expect(proc.resize).toHaveBeenCalledWith(150, 40)
    expect(liveNode.cols).toBe(150)
    expect(liveNode.headless.cols).toBe(150)
  })

  it.each([
    true,
    false,
  ])('keeps A at 140×38 when a background node wakes with cache=%s', async (hasCache) => {
    vi.useFakeTimers()
    try {
      const { db, pty, node, onTerminalResize } = createFixture()
      const command = { preset_id: 'custom', startup_command: 'fixture-cli' }
      db.updateNode(node.id, command)
      const peer = db.createNode({
        ...node,
        ...command,
        id: 'n-background',
        name: 'background',
      }).node
      const procs = new Map<string, FakeProc>()
      const spawn = vi
        .spyOn(PtyProcessSupervisor.prototype, 'spawn')
        .mockImplementation(async (input) => {
          const proc = createFakeProc()
          proc.cols = input.cols
          proc.rows = input.rows
          procs.set(input.nodeId ?? node.id, proc)
          return proc as unknown as IPty
        })
      await pty.start(node.id)
      if (hasCache) {
        pty.resize(peer.id, 80, 24)
        await pty.start(peer.id)
        await vi.advanceTimersByTimeAsync(250)
        await pty.stop(peer.id)
      }
      pty.resize(node.id, 140, 38)
      await vi.advanceTimersByTimeAsync(250)
      onTerminalResize.mockClear()
      procs.get(node.id)?.resize.mockClear()

      expect(await pty.wakes.wake(peer.id, { allowSessionIssue: true, waitReady: false })).toEqual({
        ok: true,
      })
      const expectedRows = hasCache ? 24 : 38
      const spawnGrid = spawn.mock.lastCall?.[0]
      expect([spawnGrid?.nodeId, spawnGrid?.cols, spawnGrid?.rows]).toEqual([
        peer.id,
        140,
        expectedRows,
      ])
      expect(pty.liveNodes.get(peer.id)).toMatchObject({ cols: 140, rows: expectedRows })
      await vi.advanceTimersByTimeAsync(249)
      expect(pty.liveNodes.get(node.id)).toMatchObject({ cols: 140, rows: 38 })
      await vi.advanceTimersByTimeAsync(1)
      expect(pty.liveNodes.get(node.id)).toMatchObject({ cols: 140, rows: 38 })
      expect(procs.get(node.id)?.resize).not.toHaveBeenCalled()
      expect(onTerminalResize).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('converges background PTYs to settled Stage columns after layout settles, keeping rows', async () => {
    const { db, pty, node, onTerminalResize } = createFixture()
    const peer = db.createNode({
      task_id: node.task_id,
      parent_id: null,
      name: 'peer',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: node.cwd,
      status: 'stopped',
      session_id: null,
      last_active_at: null,
      exit_code: null,
    }).node

    const third = db.createNode({
      task_id: node.task_id,
      parent_id: null,
      name: 'third',
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: node.cwd,
      status: 'stopped',
      session_id: null,
      last_active_at: null,
      exit_code: null,
    }).node

    const procs = new Map<string, FakeProc>()
    const spawnOrder = [node.id, peer.id, third.id, peer.id]
    let spawnIndex = 0
    vi.spyOn(PtyProcessSupervisor.prototype, 'spawn').mockImplementation(async (input) => {
      const fake = createFakeProc()
      fake.cols = input.cols
      fake.rows = input.rows
      const id = spawnOrder[spawnIndex++] ?? node.id
      procs.set(id, fake)
      return fake as unknown as IPty
    })

    await pty.start(node.id)
    await pty.start(peer.id)
    const rootLive = pty.liveNodes.get(node.id)
    const peerLive = pty.liveNodes.get(peer.id)
    expect(rootLive).toBeDefined()
    expect(peerLive).toBeDefined()
    if (!rootLive || !peerLive) return

    vi.useFakeTimers()
    try {
      pty.resize(peer.id, 70, 30)
      vi.advanceTimersByTime(300)
      procs.get(peer.id)?.resize.mockClear()
      onTerminalResize.mockClear()

      // Transient foreground frames resize only the foreground PTY and leave no background timer.
      for (const cols of [130, 123, 130]) {
        pty.resize(node.id, cols, 36, false)
        vi.advanceTimersByTime(40)
      }
      vi.advanceTimersByTime(500)
      expect(peerLive.cols).toBe(70)
      expect(peerLive.rows).toBe(30)
      expect(procs.get(peer.id)?.resize).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)

      // Settled foreground report converges background cols once, preserving each node's rows.
      pty.resize(node.id, 130, 36, true)
      expect(peerLive.cols).toBe(70)
      vi.advanceTimersByTime(250)

      expect(rootLive.cols).toBe(130)
      expect(rootLive.rows).toBe(36)
      expect(peerLive.cols).toBe(130)
      expect(peerLive.rows).toBe(30)
      expect(peerLive.headless.cols).toBe(130)
      expect(peerLive.headless.rows).toBe(30)
      expect(procs.get(peer.id)?.resize).toHaveBeenCalledTimes(1)
      expect(procs.get(peer.id)?.resize).toHaveBeenLastCalledWith(130, 30)
      // Background convergence must not notify resize listeners or re-enter viewport sync.
      expect(onTerminalResize).toHaveBeenCalledTimes(4)
      expect(onTerminalResize).toHaveBeenLastCalledWith(node.id, 130, 36)
      expect(onTerminalResize.mock.calls.filter((call) => call[0] === peer.id)).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }

    // New spawns inherit the foreground's last-known grid (130x36), never a background node's rows.
    await pty.start(third.id)
    expect(procs.get(third.id)?.cols).toBe(130)
    expect(procs.get(third.id)?.rows).toBe(36)
    await pty.stop(peer.id)
    await pty.start(peer.id)
    const respawnedPeer = pty.liveNodes.get(peer.id)
    expect(respawnedPeer?.cols).toBe(130)
    expect(respawnedPeer?.rows).toBe(30)
  })
})
