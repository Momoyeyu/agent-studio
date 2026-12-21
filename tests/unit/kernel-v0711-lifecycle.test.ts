import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const insertLegacyNode = (db: StudioDb, dir: string, sessionId: string): void => {
  const project = db.createProject({ name: 'legacy', root_dir: dir })
  db.db
    .prepare(
      "INSERT INTO tasks (id, project_id, name, root_node_id, created_at, updated_at) VALUES ('t-legacy', ?, 'legacy', 'n-legacy', 1, 1)"
    )
    .run(project.id)
  db.db
    .prepare(
      `INSERT INTO nodes (id, task_id, parent_id, name, role, preset_id, mode, cwd, status, session_id, user_stopped, auth_token, created_at, updated_at)
       VALUES ('n-legacy', 't-legacy', NULL, 'legacy', 'worker', 'claude', 'default', ?, 'stopped', ?, 1, 'tok-legacy', 1, 1)`
    )
    .run(dir, sessionId)
}

const bindService = (db: StudioDb) => {
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  let incarnation = 0
  const startSpy = vi.fn(async (nodeId: string) => {
    incarnation += 1
    pty.liveNodes.set(nodeId, {
      nodeId,
      incarnation,
      status: 'idle',
      userStopped: false,
    } as LiveNode)
  })
  const stopSpy = vi.fn(async (nodeId: string) => {
    pty.liveNodes.delete(nodeId)
  })
  const submitSpy = vi.fn(
    async (_nodeId: string, _text: string, options?: { onDelivered?: () => void }) => {
      options?.onDelivered?.()
      return 'delivered' as const
    }
  )
  pty.start = startSpy
  pty.stop = stopSpy
  pty.submitPrompt = submitSpy
  pty.waitUntilReadyForRecovery = vi.fn(async (nodeId: string) => ({
    ready: true,
    incarnation: pty.liveNodes.get(nodeId)?.incarnation ?? 0,
  }))
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  return { pty, service, startSpy, stopSpy, submitSpy }
}

describe('v0.7.11 kernel manual-stop retirement', () => {
  it('idempotently zeroes legacy user_stopped=1 rows on open while keeping session_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v0711-legacy-'))
    tempDirs.push(dir)
    const path = join(dir, 'studio.db')
    const sessionId = '11111111-2222-4333-8444-555555555555'

    let db = new StudioDb(path)
    insertLegacyNode(db, dir, sessionId)
    expect(db.getNode('n-legacy')).toMatchObject({ user_stopped: 1, session_id: sessionId })
    db.close()

    db = new StudioDb(path)
    expect(db.getNode('n-legacy')).toMatchObject({
      user_stopped: 0,
      session_id: sessionId,
      status: 'stopped',
    })
    db.db.prepare("UPDATE nodes SET user_stopped = 1 WHERE id = 'n-legacy'").run()
    db.close()

    db = new StudioDb(path)
    expect(db.getNode('n-legacy')?.user_stopped).toBe(0)
    db.close()

    db = new StudioDb(path)
    expect(db.getNode('n-legacy')).toMatchObject({
      user_stopped: 0,
      session_id: sessionId,
    })
    db.close()
  })

  it('wakes migrated legacy user_stopped nodes via send, startNode, and dormant restart while resuming session_id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v0711-wake-'))
    tempDirs.push(dir)
    const path = join(dir, 'studio.db')
    const rootSid = '11111111-2222-4333-8444-555555555555'
    const workerSid = '22222222-3333-4444-8555-666666666666'

    const seedDb = new StudioDb(path)
    const seed = bindService(seedDb)
    const project = seed.service.createProject({ name: 'wake', root_dir: dir })
    const { task, root } = await seed.service.createTask({
      project_id: project.id,
      name: 'wake-task',
      preset_id: 'claude',
    })
    const worker = await seed.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker', preset_id: 'claude', start: false },
      root.id
    )
    seedDb.db
      .prepare("UPDATE nodes SET status = 'stopped', session_id = ?, user_stopped = 1 WHERE id = ?")
      .run(rootSid, root.id)
    seedDb.db
      .prepare("UPDATE nodes SET status = 'stopped', session_id = ?, user_stopped = 1 WHERE id = ?")
      .run(workerSid, worker.id)
    seedDb.close()

    const db = new StudioDb(path)
    try {
      expect(db.getNode(root.id)).toMatchObject({
        status: 'stopped',
        user_stopped: 0,
        session_id: rootSid,
      })
      expect(db.getNode(worker.id)).toMatchObject({
        status: 'stopped',
        user_stopped: 0,
        session_id: workerSid,
      })
      const workerNode = db.getNode(worker.id)
      if (!workerNode) throw new Error('missing migrated worker')
      expect(buildNodeLaunch(db, workerNode).args).toEqual(
        expect.arrayContaining(['--resume', workerSid])
      )

      const { service, startSpy, stopSpy, submitSpy } = bindService(db)

      await service.startNode(task.id, root.id)
      expect(startSpy).toHaveBeenCalledWith(root.id)
      expect(db.getNode(root.id)?.session_id).toBe(rootSid)

      const sent = await service.send({
        task_id: task.id,
        from_node_id: root.id,
        targets: [worker.id],
        body: 'wake up',
        kind: 'send',
      })
      expect(sent[0]).toMatchObject({ node_id: worker.id, delivery: 'delivered' })
      expect(startSpy).toHaveBeenCalledWith(worker.id)
      expect(submitSpy).toHaveBeenCalledTimes(1)
      expect(db.getNode(worker.id)?.session_id).toBe(workerSid)

      startSpy.mockClear()
      await service.restartNode(task.id, worker.id)
      expect(stopSpy).toHaveBeenCalledWith(worker.id)
      expect(startSpy).toHaveBeenCalledWith(worker.id, undefined)
      expect(db.getNode(worker.id)?.session_id).toBe(workerSid)
    } finally {
      db.close()
    }
  })

  it('keeps session_issue blocked for agent messages while explicit startNode retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v0711-issue-'))
    tempDirs.push(dir)
    const db = new StudioDb(':memory:')
    try {
      const { service, startSpy, submitSpy } = bindService(db)
      const project = service.createProject({ name: 'issue', root_dir: dir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'issue-task',
        preset_id: 'claude',
      })
      const worker = await service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'worker',
          preset_id: 'claude',
          start: false,
        },
        root.id
      )
      db.updateNode(worker.id, { status: 'stopped', session_issue: 'missing_transcript' })
      startSpy.mockClear()

      const blocked = await service.send({
        task_id: task.id,
        from_node_id: root.id,
        targets: [worker.id],
        body: 'ping',
        kind: 'send',
      })
      expect(blocked[0]).toMatchObject({
        node_id: worker.id,
        delivery: 'failed',
        reason: 'session_issue:missing_transcript',
      })
      expect(startSpy).not.toHaveBeenCalled()
      expect(submitSpy).not.toHaveBeenCalled()

      await service.startNode(task.id, worker.id)
      expect(startSpy).toHaveBeenCalledWith(worker.id)
    } finally {
      db.close()
    }
  })

  it('blocks desktop terminal input and human sends on spawn_fault while explicit recovery still starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-v0711-spawn-fault-'))
    tempDirs.push(dir)
    const db = new StudioDb(':memory:')
    try {
      const { pty, service, startSpy, stopSpy, submitSpy } = bindService(db)
      const project = service.createProject({ name: 'terminal-fault', root_dir: dir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'terminal-fault-task',
        preset_id: 'claude',
      })
      const worker = await service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: 'worker',
          preset_id: 'claude',
          start: false,
        },
        root.id
      )
      const detail = 'API Error: connect ECONNREFUSED 127.0.0.1:18765'
      db.updateNode(worker.id, {
        status: 'stopped',
        session_issue: 'spawn_fault',
        session_issue_detail: detail,
      })
      startSpy.mockClear()
      const noticeSpy = vi.spyOn(pty, 'appendNotice')

      await expect(service.terminalInput(worker.id, 'echo RC\r', null)).rejects.toThrow(
        'session_issue:spawn_fault'
      )
      expect(startSpy).not.toHaveBeenCalled()
      expect(noticeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: worker.id }),
        expect.stringMatching(/唤醒失败：.*session_issue:spawn_fault.*未发送本次输入/)
      )
      expect(noticeSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: worker.id }),
        expect.stringContaining('重试启动')
      )
      expect(db.getNode(worker.id)).toMatchObject({
        status: 'stopped',
        session_issue: 'spawn_fault',
        session_issue_detail: detail,
      })
      await expect(service.terminalInput(worker.id, 'echo RC\r', root.id)).rejects.toThrow(
        'session_issue:spawn_fault'
      )
      expect(startSpy).not.toHaveBeenCalled()
      expect(db.getNode(worker.id)).toMatchObject({
        status: 'stopped',
        session_issue: 'spawn_fault',
        session_issue_detail: detail,
      })

      const human = await service.send({
        task_id: task.id,
        from_node_id: null,
        targets: [worker.id],
        body: 'hello',
        kind: 'user',
      })
      expect(human[0]).toMatchObject({
        node_id: worker.id,
        delivery: 'failed',
        reason: 'session_issue:spawn_fault',
      })
      expect(startSpy).not.toHaveBeenCalled()
      expect(submitSpy).not.toHaveBeenCalled()
      expect(db.getNode(worker.id)).toMatchObject({
        status: 'stopped',
        session_issue: 'spawn_fault',
        session_issue_detail: detail,
      })

      await service.startNode(task.id, worker.id)
      expect(startSpy).toHaveBeenCalledWith(worker.id)
      startSpy.mockClear()
      await service.restartNode(task.id, worker.id)
      expect(stopSpy).toHaveBeenCalledWith(worker.id)
      expect(startSpy).toHaveBeenCalledWith(worker.id, undefined)
    } finally {
      db.close()
    }
  })
})
