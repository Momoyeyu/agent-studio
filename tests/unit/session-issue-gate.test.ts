import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  blockSessionLaunchIfNeeded,
  clearSpawnFaultAfterSpawn,
  notifyParentSessionIssue,
} from '../../src/kernel/session-issue.ts'
import type { AgentNode, ResolvedLaunch } from '../../src/shared/types.ts'

const SID_A = '11111111-1111-4111-8111-111111111111'
const openDbs: StudioDb[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
})

const claudeLaunch: ResolvedLaunch = {
  command: 'claude',
  args: [],
  env: {},
  brand: 'claude',
  capabilities: null,
  freshSessionId: null,
}

const setupClaimNode = (sessionId: string | null = null) => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const project = db.createProject({ name: 'gate', root_dir: '/tmp/session-issue-gate' })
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
    cwd: '/tmp/session-issue-gate',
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
      name: 'gate-task',
      root_node_id: node.id,
      created_at: now,
      updated_at: now,
    },
    node,
    'secret-gate'
  )
  db.updateNode(node.id, { session_id: sessionId, status: 'exited', exit_code: 1 })
  return { db, node }
}

const addChild = (db: StudioDb, parent: AgentNode, id: string, name = id) =>
  db.createNode({
    id,
    task_id: parent.task_id,
    parent_id: parent.id,
    name,
    role: 'worker',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: parent.cwd,
    status: 'stopped',
    session_id: null,
    last_active_at: null,
    exit_code: null,
  }).node

describe('session_issue launch gate helpers', () => {
  it('keeps spawn_fault before the spawn and clears recovered non-spawn issues with an event', () => {
    const { db, node } = setupClaimNode(null)
    const events = { onNodesChanged: vi.fn(), onSessionIssue: vi.fn() }
    db.updateNode(node.id, {
      status: 'stopped',
      session_issue: 'spawn_fault',
      session_issue_detail: 'boot failed',
    })
    expect(
      blockSessionLaunchIfNeeded(db, db.getNode(node.id) as AgentNode, claudeLaunch, events)
    ).toBe(false)
    expect(db.getNode(node.id)).toMatchObject({
      session_issue: 'spawn_fault',
      session_issue_detail: 'boot failed',
    })
    expect(events.onNodesChanged).not.toHaveBeenCalled()

    for (const issue of ['missing_transcript', 'owner_conflict'] as const) {
      db.updateNode(node.id, {
        status: 'stopped',
        session_issue: issue,
        session_issue_detail: 'stale',
      })
      expect(
        blockSessionLaunchIfNeeded(db, db.getNode(node.id) as AgentNode, claudeLaunch, events),
        issue
      ).toBe(false)
      expect(db.getNode(node.id), issue).toMatchObject({
        session_issue: null,
        session_issue_detail: null,
      })
    }
    expect(events.onNodesChanged).toHaveBeenCalledTimes(2)
    expect(events.onNodesChanged).toHaveBeenNthCalledWith(1, node.task_id)
  })

  it('blocks a live owner conflict, overwrites the issue, and clears it once the holder releases', () => {
    const { db, node } = setupClaimNode(SID_A)
    const holder = addChild(db, node, 'n-holder', 'holder')
    db.updateNode(node.id, {
      status: 'stopped',
      session_issue: 'missing_transcript',
      session_issue_detail: 'stale',
    })
    db.db
      .prepare("UPDATE nodes SET session_id = ?, status = 'running' WHERE id = ?")
      .run(SID_A, holder.id)
    const events = { onNodesChanged: vi.fn(), onSessionIssue: vi.fn() }
    expect(
      blockSessionLaunchIfNeeded(db, db.getNode(node.id) as AgentNode, claudeLaunch, events)
    ).toBe(true)
    expect(db.getNode(node.id)).toMatchObject({
      status: 'stopped',
      session_issue: 'owner_conflict',
      session_issue_detail: 'gate / gate-task / holder (n-holder) · 状态：running · 活跃绑定',
    })
    expect(events.onSessionIssue).toHaveBeenCalledWith(node.id, 'owner_conflict', 'holder')
    expect(events.onNodesChanged).toHaveBeenCalledWith(node.task_id)

    events.onSessionIssue.mockClear()
    expect(
      blockSessionLaunchIfNeeded(db, db.getNode(node.id) as AgentNode, claudeLaunch, events)
    ).toBe(true)
    expect(events.onSessionIssue).not.toHaveBeenCalled()

    db.db
      .prepare("UPDATE nodes SET session_id = NULL, status = 'stopped' WHERE id = ?")
      .run(holder.id)
    events.onNodesChanged.mockClear()
    expect(
      blockSessionLaunchIfNeeded(db, db.getNode(node.id) as AgentNode, claudeLaunch, events)
    ).toBe(false)
    expect(db.getNode(node.id)).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(events.onNodesChanged).toHaveBeenCalledWith(node.task_id)
  })

  it('clears only spawn_fault after a successful spawn and skips non-spawn issues', () => {
    const { db, node } = setupClaimNode(SID_A)
    const events = { onNodesChanged: vi.fn() }
    db.updateNode(node.id, {
      session_issue: 'missing_transcript',
      session_issue_detail: 'keep',
    })
    clearSpawnFaultAfterSpawn(db, node.id, events)
    expect(db.getNode(node.id)).toMatchObject({
      session_issue: 'missing_transcript',
      session_issue_detail: 'keep',
    })
    expect(events.onNodesChanged).not.toHaveBeenCalled()

    db.updateNode(node.id, { session_issue: 'spawn_fault', session_issue_detail: 'ECONNREFUSED' })
    clearSpawnFaultAfterSpawn(db, node.id, events)
    expect(db.getNode(node.id)).toMatchObject({ session_issue: null, session_issue_detail: null })
    expect(events.onNodesChanged).toHaveBeenCalledWith(node.task_id)

    clearSpawnFaultAfterSpawn(db, 'n-missing', events)
    expect(events.onNodesChanged).toHaveBeenCalledTimes(1)
  })

  it('gives parents distinct English recovery guidance for each session issue', () => {
    const { db, node: parent } = setupClaimNode(null)
    const faultChild = addChild(db, parent, 'n-fault')
    db.updateNode(faultChild.id, {
      session_issue: 'spawn_fault',
      session_issue_detail:
        'API Error: connect ECONNREFUSED 127.0.0.1:18765\nCheck that the local daemon is running.',
    })
    notifyParentSessionIssue(db, db.getNode(faultChild.id) as AgentNode, 'spawn_fault')
    notifyParentSessionIssue(db, addChild(db, parent, 'n-transcript'), 'missing_transcript')
    notifyParentSessionIssue(db, addChild(db, parent, 'n-conflict'), 'owner_conflict', 'peer')

    const notices = db
      .listMessages(parent.task_id, parent.id)
      .filter((m) => m.body.includes('[session_issue:'))
    expect(notices).toHaveLength(3)
    const byIssue = (issue: string) =>
      notices.find((m) => m.body.includes(`[session_issue:${issue}]`))?.body ?? ''
    const faultBody = byIssue('spawn_fault')
    for (const notice of notices) expect(notice.body).not.toMatch(/\p{Script=Han}/u)
    expect(faultBody).toContain('Local service failed to start')
    expect(faultBody).toContain('ECONNREFUSED 127.0.0.1:18765')
    expect(faultBody).toContain('stayed stopped')
    expect(faultBody).toContain('retry startup')
    expect(faultBody).toContain('a new session')
    expect(faultBody).not.toContain('transcript is missing')
    expect(faultBody).not.toContain('Restore the file')
    expect(faultBody).not.toContain('retry recovery')
    const transcriptBody = byIssue('missing_transcript')
    expect(transcriptBody).toContain('original transcript is missing')
    expect(transcriptBody).toContain('Restore the file')
    expect(transcriptBody).toContain('retry recovery')
    const conflictBody = byIssue('owner_conflict')
    expect(conflictBody).toContain('Session ownership conflict')
    expect(conflictBody).toContain('peer')
    expect(conflictBody).toContain('release the existing binding and resume')
    expect(conflictBody).toContain('a new session')
    expect(conflictBody).not.toContain('retry recovery')
    expect(conflictBody).not.toContain('Restore the file')
    expect(db.getNode(parent.id)?.unread_count).toBe(3)
  })
})
