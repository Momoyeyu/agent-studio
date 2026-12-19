import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const SID = '11111111-1111-4111-8111-111111111111'
const SID_OTHER = '22222222-2222-4222-8222-222222222222'
const dirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // Already closed.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

let segmentSeq = 0

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-conflict-recovery-'))
  dirs.push(dir)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const project = db.createProject({ name: 'Release Project', root_dir: dir })
  const root: AgentNode = {
    id: 'n-root',
    task_id: 'task-release',
    parent_id: null,
    name: 'Release',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: dir,
    status: 'stopped',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: 1000,
    updated_at: 1000,
  }
  db.insertTaskWithRoot(
    {
      id: root.task_id,
      project_id: project.id,
      name: 'Release Task',
      root_node_id: root.id,
      created_at: 1000,
      updated_at: 1000,
    },
    root,
    'token-root'
  )
  const addNode = (id: string, name: string): AgentNode =>
    db.createNode({
      id,
      task_id: root.task_id,
      parent_id: root.id,
      name,
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      cwd: dir,
      status: 'stopped',
      session_id: null,
      last_active_at: null,
      exit_code: null,
    }).node
  const setNode = (
    node: AgentNode,
    patch: {
      status: string
      session_id: string | null
      issue?: string | null
      detail?: string | null
    }
  ) => {
    db.db
      .prepare(
        'UPDATE nodes SET status = ?, session_id = ?, session_issue = ?, session_issue_detail = ? WHERE id = ?'
      )
      .run(patch.status, patch.session_id, patch.issue ?? null, patch.detail ?? null, node.id)
  }
  const addSegment = (node: AgentNode, sessionId: string) => {
    segmentSeq += 1
    db.db.prepare('DELETE FROM node_session_segments WHERE node_id = ?').run(node.id)
    db.db
      .prepare(
        `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
         VALUES (?, ?, ?, ?, 'resume', 'claude', ?, ?, 1000, NULL)`
      )
      .run(`seg-rec-${segmentSeq}`, node.id, node.task_id, segmentSeq, sessionId, dir)
  }
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  const live = new Set<string>()
  const started: string[] = []
  const stopped: string[] = []
  pty.start = vi.fn(async (id: string) => {
    started.push(id)
    live.add(id)
  })
  pty.stop = vi.fn(async (id: string) => {
    stopped.push(id)
    live.delete(id)
    db.updateNode(id, { status: 'stopped' })
  })
  pty.isLive = (id: string) => live.has(id)
  pty.isStopping = vi.fn(() => false)
  const emitted: string[] = []
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: (taskId) => emitted.push(taskId),
    presets: () => {},
  })
  const makeTargetWithHolder = (detail = 'old') => {
    const target = addNode('n-target', 'Target')
    setNode(target, {
      status: 'stopped',
      session_id: SID,
      issue: 'owner_conflict',
      detail,
    })
    const holder = addNode('n-holder', 'Holder')
    setNode(holder, { status: 'stopped', session_id: SID })
    addSegment(holder, SID)
    return { target, holder }
  }
  return {
    db,
    project,
    root,
    pty,
    live,
    service,
    started,
    stopped,
    emitted,
    addNode,
    setNode,
    addSegment,
    makeTargetWithHolder,
  }
}

describe('K5 releaseSessionConflict failure and race recovery', () => {
  it('restores owner_conflict with the latest detail when active holder stop fails', async () => {
    const {
      db,
      project,
      root,
      pty,
      stopped,
      started,
      emitted,
      service,
      addNode,
      setNode,
      addSegment,
    } = setup()
    const target = addNode('n-target', 'Target')
    setNode(target, {
      status: 'stopped',
      session_id: SID,
      issue: 'owner_conflict',
      detail: 'old',
    })
    const holder = addNode('n-holder', 'Holder')
    setNode(holder, { status: 'running', session_id: SID })
    addSegment(holder, SID)
    db.db
      .prepare(
        `INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, source, was_status,
          needs_continue, had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at)
         VALUES (?, ?, ?, ?, 'shutdown', 'running', 0, 0, ?, 0, 'pending', NULL, 1000, NULL, 1000)`
      )
      .run(holder.id, holder.task_id, project.id, holder.name, SID)
    pty.stop = vi.fn(async (id: string) => {
      stopped.push(id)
      throw new Error('stop failed')
    })

    const result = await service.releaseSessionConflict(root.task_id, target.id)
    expect(result).toMatchObject({
      id: target.id,
      status: 'stopped',
      session_issue: 'owner_conflict',
      session_issue_detail:
        'Release Project / Release Task / Holder (n-holder) · 状态：running · 活跃绑定',
    })
    expect(stopped).toEqual([holder.id])
    expect(started).toEqual([])
    expect(pty.isLive(target.id)).toBe(false)
    expect(emitted).toContain(root.task_id)
    const holderSegment = db.db
      .prepare('SELECT ended_at FROM node_session_segments WHERE node_id = ? AND session_id = ?')
      .get(holder.id, SID) as { ended_at: number | null }
    expect(holderSegment.ended_at).toBeNull()
    const holderRecovery = db.db
      .prepare('SELECT session_id FROM recovery_entries WHERE node_id = ?')
      .get(holder.id) as { session_id: string | null }
    expect(holderRecovery.session_id).toBe(SID)
    expect(db.getNode(holder.id)?.session_id).toBe(SID)
  })

  it('does not stop a live holder already switched to another session', async () => {
    const { db, root, pty, stopped, started, service, makeTargetWithHolder } = setup()
    const { target, holder } = makeTargetWithHolder('old')
    db.db.prepare("UPDATE nodes SET status = 'running' WHERE id = ?").run(holder.id)
    pty.liveNodes.set(holder.id, {
      nodeId: holder.id,
      boundSessionId: SID_OTHER,
      expectedInitialSessionId: null,
      pendingSwitchAt: 0,
    } as never)

    const result = await service.releaseSessionConflict(root.task_id, target.id)
    expect(stopped).toEqual([])
    expect(started).toEqual([])
    expect(result).toMatchObject({
      session_issue: 'owner_conflict',
      session_issue_detail:
        'Release Project / Release Task / Holder (n-holder) · 状态：running · 活跃绑定',
    })
    expect(db.getNode(holder.id)?.session_id).toBe(SID)

    const expectedMismatch = setup()
    const expectedTarget = expectedMismatch.makeTargetWithHolder('old')
    expectedMismatch.db.db
      .prepare("UPDATE nodes SET status = 'running' WHERE id = ?")
      .run(expectedTarget.holder.id)
    expectedMismatch.pty.liveNodes.set(expectedTarget.holder.id, {
      nodeId: expectedTarget.holder.id,
      boundSessionId: null,
      expectedInitialSessionId: SID_OTHER,
      pendingSwitchAt: 0,
    } as never)
    const expectedResult = await expectedMismatch.service.releaseSessionConflict(
      expectedMismatch.root.task_id,
      expectedTarget.target.id
    )
    expect(expectedMismatch.stopped).toEqual([])
    expect(expectedResult.session_issue).toBe('owner_conflict')
  })

  it('stops a live holder whose pendingSwitchAt is set but still bound to the same session', async () => {
    const { db, root, pty, stopped, started, service, makeTargetWithHolder } = setup()
    const { target, holder } = makeTargetWithHolder('old')
    db.db.prepare("UPDATE nodes SET status = 'running' WHERE id = ?").run(holder.id)
    pty.liveNodes.set(holder.id, {
      nodeId: holder.id,
      boundSessionId: SID,
      expectedInitialSessionId: null,
      pendingSwitchAt: 1234,
    } as never)

    const result = await service.releaseSessionConflict(root.task_id, target.id)
    expect(stopped).toEqual([holder.id])
    expect(started).toEqual([target.id])
    expect(result.session_issue).toBeNull()
  })

  it('restores owner_conflict after a failed start and preserves a non-conflict block', async () => {
    const failed = setup()
    const failedTarget = failed.makeTargetWithHolder('previous detail')
    failed.pty.start = vi.fn(async () => {
      throw new Error('spawn exploded')
    })
    const restored = await failed.service.releaseSessionConflict(
      failed.root.task_id,
      failedTarget.target.id
    )
    expect(restored).toMatchObject({
      status: 'stopped',
      session_issue: 'owner_conflict',
      session_issue_detail: 'previous detail',
    })
    expect(failed.db.getNode(failedTarget.holder.id)?.session_id).toBeNull()

    const blocked = setup()
    const blockedTarget = blocked.makeTargetWithHolder('old')
    blocked.pty.start = vi.fn(async (id: string) => {
      blocked.db.updateNode(id, {
        status: 'stopped',
        session_issue: 'missing_transcript',
        session_issue_detail: null,
      })
    })
    const preserved = await blocked.service.releaseSessionConflict(
      blocked.root.task_id,
      blockedTarget.target.id
    )
    expect(preserved).toMatchObject({
      session_issue: 'missing_transcript',
      session_issue_detail: null,
    })
    expect(blocked.pty.isLive(blockedTarget.target.id)).toBe(false)
  })
})
