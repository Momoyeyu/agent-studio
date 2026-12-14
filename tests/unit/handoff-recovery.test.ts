import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { deliverRecoveredHandoff, getPendingHandoff } from '../../src/kernel/handoff-recovery.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { RecoveryManager } from '../../src/kernel/recovery.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const dirs: string[] = []
const dbs: StudioDb[] = []

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed by the test.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const seedTask = (db: StudioDb, cwd: string) => {
  const project = db.createProject({ name: 'proj', root_dir: cwd })
  const now = Date.now()
  const root: AgentNode = {
    id: 't-1-root',
    task_id: 't-1',
    parent_id: null,
    name: 'boss',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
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
      id: 't-1',
      project_id: project.id,
      name: 't-1',
      root_node_id: root.id,
      created_at: now,
      updated_at: now,
    },
    root,
    'node-secret'
  )
  return { root, project }
}

const stubPtyForHandoff = (db: StudioDb) => {
  const pty = new PtyManager(
    db,
    { onTerminal: () => undefined, onNodesChanged: () => undefined },
    () => ({})
  )
  vi.spyOn(pty, 'flushSessionCapture').mockImplementation(() => null)
  vi.spyOn(pty, 'isLive').mockReturnValue(false)
  vi.spyOn(pty, 'stop').mockResolvedValue()
  vi.spyOn(pty, 'start').mockResolvedValue()
  vi.spyOn(pty, 'appendNotice').mockImplementation(() => null)
  return pty
}

describe('S9②: interrupted Handoff persistence and recovery redelivery', () => {
  it('persists a queued handoff, redelivers it once after kernel restart, and skips bare continue', async () => {
    const cwd = makeDir('studio-s9-cwd-')
    const dbPath = join(cwd, 'studio.db')
    const db1 = new StudioDb(dbPath)
    const { root, project } = seedTask(db1, cwd)
    db1.updateNode(root.id, { session_id: 'sess-before', status: 'idle' })

    const pty1 = stubPtyForHandoff(db1)
    // Simulate kernel exit while the handoff prompt is still waiting for readiness.
    const pendingDelivery = new Promise<'delivered'>(() => {})
    const submit1 = vi.spyOn(pty1, 'submitPrompt').mockReturnValue(pendingDelivery)
    const service1 = new StudioService(db1, pty1, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })

    await service1.handoffNode({
      task_id: 't-1',
      target: root.id,
      preset_id: 'codex',
      handoff: true,
      handoff_note: 'carry context',
    })
    expect(submit1).toHaveBeenCalledTimes(1)
    const saved = getPendingHandoff(db1, root.id)
    expect(saved?.prompt).toContain('carry context')

    // An ordinary interaction system notice must never be redelivered as a handoff.
    const notice = db1.insertMessage({
      task_id: 't-1',
      from_node_id: null,
      to_node_id: root.id,
      kind: 'system',
      body: '[代处理交互] approval needed',
    })
    const now = Date.now()
    db1.replaceRecoveryEntries([
      {
        node_id: root.id,
        task_id: 't-1',
        project_id: project.id,
        node_name: root.name,
        source: 'shutdown',
        was_status: 'running',
        needs_continue: true,
        had_interaction: false,
        session_id: db1.getNode(root.id)?.session_id ?? null,
        priority: 110,
        state: 'pending',
        error: null,
        captured_at: now,
        continued_at: null,
        updated_at: now,
      },
    ])
    db1.close()

    const db2 = new StudioDb(dbPath)
    dbs.push(db2)
    const submit2 = vi.fn(async (_nodeId: string, _prompt: string) => 'delivered' as const)
    const sendContinue = vi.fn(async () => true)
    const pty2 = {
      isLive: () => false,
      start: async () => undefined,
      submitPrompt: submit2,
      sendRecoveryContinue: sendContinue,
      waitUntilReadyForRecovery: async () => ({ ready: true, incarnation: 1 }),
    } as unknown as PtyManager
    const recovery = new RecoveryManager(db2, pty2, () => undefined, { staggerMs: 0 })
    await recovery.start({ force: true })

    expect(submit2).toHaveBeenCalledTimes(1)
    expect(submit2.mock.calls[0]?.[1]).toContain('carry context')
    expect(sendContinue).not.toHaveBeenCalled()
    expect(getPendingHandoff(db2, root.id)).toBeNull()
    expect(db2.getRecoveryEntry(root.id)?.state).toBe('continued')
    const messages = db2.listMessages('t-1', root.id)
    expect(messages.find((m) => m.id === saved?.message_id)?.delivery).toBe('delivered')
    expect(messages.find((m) => m.id === notice.id)?.delivery).toBe('pending')

    expect(await deliverRecoveredHandoff({ db: db2, pty: pty2, nodeId: root.id })).toBe('none')
    expect(submit2).toHaveBeenCalledTimes(1)
  })

  it('clears pending handoffs on dismiss and keeps the row when redelivery fails', async () => {
    const cwd = makeDir('studio-s9-dismiss-')
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const { root } = seedTask(db, cwd)
    db.updateNode(root.id, { session_id: 'sess-before' })
    const pty = stubPtyForHandoff(db)
    vi.spyOn(pty, 'submitPrompt').mockRejectedValue(new Error('not ready'))
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })

    await service.handoffNode({
      task_id: 't-1',
      target: root.id,
      preset_id: 'codex',
      handoff: true,
    })
    await vi.waitFor(() => expect(db.listMessages('t-1', root.id)[0]?.delivery).toBe('failed'))
    expect(getPendingHandoff(db, root.id)).not.toBeNull()

    service.dismissHandoff(root.id)
    expect(getPendingHandoff(db, root.id)).toBeNull()
  })
})
