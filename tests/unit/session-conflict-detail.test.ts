import { describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  describeSessionOwnerConflict,
  formatSessionConflictDetail,
} from '../../src/kernel/session-conflict.ts'
import {
  blockSessionLaunchIfNeeded,
  notifyParentSessionIssue,
} from '../../src/kernel/session-issue.ts'
import type { AgentNode, ResolvedLaunch } from '../../src/shared/types.ts'

const SID = '11111111-1111-4111-8111-111111111111'
const claudeLaunch: ResolvedLaunch = {
  command: 'claude',
  args: [],
  env: {},
  brand: 'claude',
  capabilities: null,
  freshSessionId: null,
}

const nodeBase = (id: string, taskId: string, parentId: string | null, cwd: string): AgentNode => ({
  id,
  task_id: taskId,
  parent_id: parentId,
  name: id,
  role: parentId ? 'worker' : 'leader',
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
  created_at: 1000,
  updated_at: 1000,
})

describe('K4 owner conflict detail formatting', () => {
  it('formats holder rows with kinds, missing names, and single-line sanitization', () => {
    const detail = formatSessionConflictDetail([
      {
        id: 'n-a',
        name: 'Alpha',
        task_id: 't1',
        project_id: 'p1',
        project_name: 'Project One',
        task_name: 'Task One',
        status: 'running',
        session_id: SID,
        kind: 'active_binding',
        has_pending_recovery: false,
      },
      {
        id: 'n-b',
        name: 'Beta',
        task_id: 't2',
        project_id: null,
        project_name: null,
        task_name: null,
        status: 'stopped',
        session_id: null,
        kind: 'pending_recovery',
        has_pending_recovery: true,
      },
      {
        id: 'n-c',
        name: 'Gamma\nLine',
        task_id: 't3',
        project_id: 'p3',
        project_name: 'P3',
        task_name: 'T3',
        status: 'idle',
        session_id: null,
        kind: 'open_segment',
        has_pending_recovery: false,
      },
    ])
    expect(detail).toBe(
      'Project One / Task One / Alpha (n-a) · 状态：running · 活跃绑定；? / ? / Beta (n-b) · 状态：stopped · 待恢复；P3 / T3 / Gamma Line (n-c) · 状态：idle · 未关闭段'
    )
    expect(detail).not.toMatch(/[\r\n]/)
  })

  it('orders multiple holders with the primary first and includes the detail in parent notices', () => {
    const db = new StudioDb(':memory:')
    try {
      const project = db.createProject({
        name: 'Release Project',
        root_dir: '/tmp/conflict-detail',
      })
      const root = {
        ...nodeBase('n-root', 'task-release', null, project.root_dir),
        name: 'Release',
      }
      db.insertTaskWithRoot(
        {
          id: 'task-release',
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
          ...nodeBase(id, root.task_id, root.id, root.cwd),
          name,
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

      const target = addNode('n-target', 'Target')
      setNode(target, { status: 'stopped', session_id: SID, issue: 'owner_conflict' })
      const stopped = addNode('n-stopped', 'Stopped Holder')
      setNode(stopped, { status: 'stopped', session_id: SID })
      const active = addNode('n-active', 'Active Holder')
      setNode(active, { status: 'running', session_id: SID })
      const detail = describeSessionOwnerConflict(db.db, target.id, SID)?.detail ?? ''
      expect(detail).toBe(
        'Release Project / Release Task / Active Holder (n-active) · 状态：running · 活跃绑定；Release Project / Release Task / Stopped Holder (n-stopped) · 状态：stopped · 活跃绑定'
      )

      const child = addNode('n-child', 'Child')
      setNode(child, {
        status: 'stopped',
        session_id: SID,
        issue: 'owner_conflict',
        detail,
      })
      notifyParentSessionIssue(db, db.getNode(child.id) as AgentNode, 'owner_conflict', 'Fallback')
      const notice = db
        .listMessages(root.task_id, root.id)
        .find((m) => m.body.includes('[session_issue:owner_conflict]'))
      expect(notice?.body).toContain(detail)
      expect(notice?.body).not.toContain('current owner: Fallback')
    } finally {
      db.close()
    }
  })

  it('writes the exact pending-recovery detail through the launch gate without reaping its segment', () => {
    const db = new StudioDb(':memory:')
    try {
      const project = db.createProject({ name: 'proj-p', root_dir: '/tmp/conflict-gate' })
      const root = {
        ...nodeBase('n-root', 'task-p', null, project.root_dir),
        name: 'Leader',
      }
      db.insertTaskWithRoot(
        {
          id: 'task-p',
          project_id: project.id,
          name: 'task-p',
          root_node_id: root.id,
          created_at: 1000,
          updated_at: 1000,
        },
        root,
        'token-root'
      )
      const addNode = (id: string, name: string): AgentNode =>
        db.createNode({
          ...nodeBase(id, root.task_id, root.id, root.cwd),
          name,
          last_active_at: null,
          exit_code: null,
        }).node
      const setNode = (
        node: AgentNode,
        status: string,
        sessionId: string | null,
        issue: string | null = null
      ) => {
        db.db
          .prepare(
            'UPDATE nodes SET status = ?, session_id = ?, session_issue = ?, session_issue_detail = NULL WHERE id = ?'
          )
          .run(status, sessionId, issue, node.id)
      }
      const owner = addNode('n-owner-a', 'OwnerA')
      setNode(owner, 'stopped', SID)
      const holder = addNode('n-recover-b', 'RecoverB')
      setNode(holder, 'stopped', null)
      db.db
        .prepare(
          `INSERT INTO node_session_segments (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, started_at, ended_at)
           VALUES ('seg-p1', ?, ?, 1, 'resume', 'claude', ?, ?, 100, NULL)`
        )
        .run(holder.id, holder.task_id, SID, holder.cwd)
      db.db
        .prepare(
          `INSERT INTO recovery_entries (node_id, task_id, project_id, node_name, source, was_status,
            needs_continue, had_interaction, session_id, priority, state, error, captured_at, continued_at, updated_at)
           VALUES (?, ?, ?, ?, 'shutdown', 'running', 0, 0, ?, 0, 'pending', NULL, 1000, NULL, 1000)`
        )
        .run(holder.id, holder.task_id, project.id, holder.name, SID)

      const events = { onNodesChanged: () => {}, onSessionIssue: () => {} }
      expect(
        blockSessionLaunchIfNeeded(db, db.getNode(owner.id) as AgentNode, claudeLaunch, events)
      ).toBe(true)
      expect(db.getNode(owner.id)).toMatchObject({
        status: 'stopped',
        session_issue: 'owner_conflict',
        session_issue_detail: 'proj-p / task-p / RecoverB (n-recover-b) · 状态：stopped · 待恢复',
      })
      const holderSegment = db.db
        .prepare('SELECT ended_at FROM node_session_segments WHERE id = ?')
        .get('seg-p1') as { ended_at: number | null }
      expect(holderSegment.ended_at).toBeNull()
    } finally {
      db.close()
    }
  })
})
