import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from '@lydell/node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { PtyProcessSupervisor } from '../../src/kernel/pty-process.ts'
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
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  managers.push(pty)
  const node = seedRootNode(db, cwd)
  return { db, pty, node }
}

describe('PtyManager size reconciliation', () => {
  beforeEach(() => {
    vi.spyOn(PtyProcessSupervisor.prototype, 'stop').mockResolvedValue()
    vi.spyOn(PtyProcessSupervisor.prototype, 'killOrphan').mockImplementation(() => {})
  })

  afterEach(async () => {
    for (const pty of managers.splice(0)) await pty.stopAll()
    for (const db of dbs.splice(0)) db.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('applies a resize that arrives while spawn is in flight once the live node registers', async () => {
    const { pty, node } = createFixture()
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

    const liveNode = pty.liveNodes.get(node.id)
    expect(proc.resize).toHaveBeenCalledWith(164, 44)
    expect(liveNode?.cols).toBe(164)
    expect(liveNode?.rows).toBe(44)
    expect(liveNode?.headless.cols).toBe(164)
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
})
