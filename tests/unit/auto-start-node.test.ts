import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  type AutoStartNode,
  createAutoStartTracker,
  decideAutoStart,
  describeAutoStartFailure,
} from '../../src/renderer/src/auto-start-node.ts'
import type { NodeStatus, RecoveryStatus, SessionIssue } from '../../src/shared/types.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const makeNode = (
  id: string,
  status: NodeStatus,
  sessionIssue: SessionIssue | null = null
): AutoStartNode => ({ id, status, session_issue: sessionIssue })

const recoveringStatus = (nodeId: string, state: 'pending' | 'starting' | 'done' | 'failed') =>
  ({
    phase: 'running',
    items: [{ node_id: nodeId, state }],
  }) as unknown as Pick<RecoveryStatus, 'phase' | 'items'>

describe('decideAutoStart', () => {
  it('starts dormant stopped and exited nodes regardless of exit code', () => {
    for (const status of ['stopped', 'exited'] as const) {
      const node = makeNode('n-1', status)
      expect(
        decideAutoStart({
          ready: true,
          selectedNodeId: 'n-1',
          node,
          recoveryStatus: null,
          attemptedNodeId: null,
        })
      ).toEqual({ start: true, nodeId: 'n-1' })
    }
  })

  it('skips live, session_issue, recovering, not-ready, and mismatched selections', () => {
    const base = { ready: true, selectedNodeId: 'n-1', recoveryStatus: null, attemptedNodeId: null }
    for (const status of ['starting', 'running', 'idle'] as const) {
      expect(decideAutoStart({ ...base, node: makeNode('n-1', status) })).toEqual({
        start: false,
        reason: 'live',
      })
    }
    for (const issue of ['owner_conflict', 'missing_transcript', 'spawn_fault'] as const) {
      expect(decideAutoStart({ ...base, node: makeNode('n-1', 'stopped', issue) })).toEqual({
        start: false,
        reason: 'session_issue',
      })
    }
    for (const state of ['pending', 'starting'] as const) {
      expect(
        decideAutoStart({
          ...base,
          node: makeNode('n-1', 'stopped'),
          recoveryStatus: recoveringStatus('n-1', state),
        })
      ).toEqual({ start: false, reason: 'recovering' })
    }
    expect(decideAutoStart({ ...base, ready: false, node: makeNode('n-1', 'stopped') })).toEqual({
      start: false,
      reason: 'not_ready',
    })
    expect(decideAutoStart({ ...base, node: makeNode('n-2', 'stopped') })).toEqual({
      start: false,
      reason: 'no_selection',
    })
    expect(decideAutoStart({ ...base, selectedNodeId: null, node: null })).toEqual({
      start: false,
      reason: 'no_selection',
    })
  })
})

describe('createAutoStartTracker per-visit budget', () => {
  it('starts once per visit, never re-launches after a re-exit, and resets when switching away and back', () => {
    const tracker = createAutoStartTracker()
    const startNode = vi.fn()
    const visit = (selectedNodeId: string | null, node: AutoStartNode | null, ready = true) => {
      const decision = tracker.evaluate({ ready, selectedNodeId, node, recoveryStatus: null })
      if (decision.start) startNode(decision.nodeId)
      return decision
    }

    expect(visit('n-a', makeNode('n-a', 'stopped'))).toEqual({ start: true, nodeId: 'n-a' })
    expect(visit('n-a', makeNode('n-a', 'starting'))).toEqual({ start: false, reason: 'live' })
    expect(visit('n-a', makeNode('n-a', 'running'))).toEqual({ start: false, reason: 'live' })
    expect(visit('n-a', makeNode('n-a', 'exited'))).toEqual({
      start: false,
      reason: 'already_attempted',
    })
    expect(startNode).toHaveBeenCalledTimes(1)

    expect(visit('n-b', makeNode('n-b', 'exited'))).toEqual({ start: true, nodeId: 'n-b' })
    expect(visit('n-a', makeNode('n-a', 'exited'))).toEqual({ start: true, nodeId: 'n-a' })
    expect(visit('n-a', makeNode('n-a', 'exited'))).toEqual({
      start: false,
      reason: 'already_attempted',
    })
    expect(startNode.mock.calls).toEqual([['n-a'], ['n-b'], ['n-a']])
  })

  it('auto-starts once if kernel recovery ends without making the node live', () => {
    const tracker = createAutoStartTracker()
    const stopped = makeNode('n-a', 'stopped')
    expect(
      tracker.evaluate({
        ready: true,
        selectedNodeId: 'n-a',
        node: stopped,
        recoveryStatus: recoveringStatus('n-a', 'starting'),
      })
    ).toEqual({ start: false, reason: 'recovering' })
    expect(
      tracker.evaluate({
        ready: true,
        selectedNodeId: 'n-a',
        node: stopped,
        recoveryStatus: null,
      })
    ).toEqual({ start: true, nodeId: 'n-a' })
  })

  it('only wakes the single displayed node across multi-node tasks and task switches (no_batch_wake)', () => {
    const tracker = createAutoStartTracker()
    const started: string[] = []
    const nodes: Record<string, AutoStartNode> = {
      'task-1-root': makeNode('task-1-root', 'stopped'),
      'task-1-w1': makeNode('task-1-w1', 'stopped'),
      'task-1-w2': makeNode('task-1-w2', 'exited'),
      'task-2-root': makeNode('task-2-root', 'exited'),
      'task-2-w1': makeNode('task-2-w1', 'stopped'),
    }
    const display = (selectedNodeId: string) => {
      const decision = tracker.evaluate({
        ready: true,
        selectedNodeId,
        node: nodes[selectedNodeId] ?? null,
        recoveryStatus: null,
      })
      if (decision.start) started.push(decision.nodeId)
    }

    display('task-1-w1')
    expect(started).toEqual(['task-1-w1'])
    display('task-2-w1')
    expect(started).toEqual(['task-1-w1', 'task-2-w1'])
  })
})

describe('describeAutoStartFailure', () => {
  it('stays silent for live nodes and session issues, and formats immediate exits concisely', () => {
    expect(
      describeAutoStartFailure({
        name: 'W',
        status: 'starting',
        exit_code: null,
        session_issue: null,
      })
    ).toBeNull()
    expect(
      describeAutoStartFailure({
        name: 'W',
        status: 'exited',
        exit_code: 1,
        session_issue: 'spawn_fault',
      })
    ).toBeNull()
    expect(
      describeAutoStartFailure({ name: 'W', status: 'exited', exit_code: 1, session_issue: null })
    ).toBe('启动失败：W 当前状态为 exited (code 1)')
    expect(
      describeAutoStartFailure({
        name: 'W',
        status: 'stopped',
        exit_code: null,
        session_issue: null,
      })
    ).toBe('启动失败：W 当前状态为 stopped')
  })
})

describe('auto-start mount location contract', () => {
  it('mounts useAutoStartSelectedNode in App.tsx rather than WorkspaceStage', () => {
    const app = readFileSync(join(REPO_ROOT, 'src/renderer/src/App.tsx'), 'utf8')
    const stage = readFileSync(
      join(REPO_ROOT, 'src/renderer/src/components/WorkspaceStage.tsx'),
      'utf8'
    )
    expect(app).toContain('useAutoStartSelectedNode({')
    expect(app).toContain('selectedNodeId: store.selectedNodeId')
    expect(stage).not.toContain('useAutoStartSelectedNode')
  })
})
