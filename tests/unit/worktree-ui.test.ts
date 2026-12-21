import { describe, expect, it } from 'vitest'
import {
  canOfferWorktree,
  collectSubtreeNodes,
  formatWorktreeBranchLabel,
  formatWorktreeRisk,
  getManagedWorktreeNodes,
  hasAnyWorktreeRisk,
  isWorktreeRisky,
  resolveRecruitWorktreeInput,
} from '../../src/renderer/src/components/worktree-ui.ts'
import type { ManagedWorktreeInfo } from '../../src/shared/types.ts'

const makeWorktree = (overrides: Partial<ManagedWorktreeInfo> = {}): ManagedWorktreeInfo => ({
  node_id: 'n-1',
  name: 'UI-Dev',
  path: '/repo/.agent-studio/tasks/t1/worktrees/ui-dev-1',
  branch: 'studio/t1/ui-dev-1',
  base_ref: 'main',
  exists_on_disk: true,
  is_clean: true,
  risks: [],
  ...overrides,
})

describe('worktree-ui', () => {
  it('offers worktrees only for git repositories with commits', () => {
    expect(canOfferWorktree(null)).toBe(false)
    expect(
      canOfferWorktree({
        is_git_repo: false,
        has_commits: false,
        current_branch: null,
        branches: [],
      })
    ).toBe(false)
    expect(
      canOfferWorktree({
        is_git_repo: true,
        has_commits: false,
        current_branch: 'main',
        branches: [],
      })
    ).toBe(false)
    expect(
      canOfferWorktree({
        is_git_repo: true,
        has_commits: true,
        current_branch: 'main',
        branches: ['main'],
      })
    ).toBe(true)
  })

  it('trims worktree_base and omits it when worktrees are disabled', () => {
    expect(resolveRecruitWorktreeInput(true, '  origin/main  ')).toEqual({
      worktree: true,
      worktree_base: 'origin/main',
    })
    expect(resolveRecruitWorktreeInput(true, '   ')).toEqual({
      worktree: true,
      worktree_base: null,
    })
    expect(resolveRecruitWorktreeInput(false, 'main')).toEqual({
      worktree: false,
      worktree_base: null,
    })
  })

  it('collects subtree nodes scoped to the task and filters managed worktrees', () => {
    const nodes = [
      { id: 'boss', parent_id: null, task_id: 't1', worktree_managed: false },
      { id: 'lead', parent_id: 'boss', task_id: 't1', worktree_managed: false },
      { id: 'w1', parent_id: 'lead', task_id: 't1', worktree_managed: true },
      { id: 'w2', parent_id: 'w1', task_id: 't1', worktree_managed: null },
      { id: 'other', parent_id: 'boss', task_id: 't2', worktree_managed: true },
    ]
    const subtree = collectSubtreeNodes(nodes, 't1', 'lead')
    expect(subtree.map((n) => n.id)).toEqual(['lead', 'w1', 'w2'])
    expect(getManagedWorktreeNodes(subtree).map((n) => n.id)).toEqual(['w1'])
    expect(getManagedWorktreeNodes(collectSubtreeNodes(nodes, 't1', 'w2'))).toEqual([])
  })

  it('treats dirty, risk-bearing, or failed inspections as risky', () => {
    const clean = makeWorktree()
    const dirty = makeWorktree({
      is_clean: false,
      risks: [{ code: 'uncommitted', summary: '2 uncommitted change(s)', count: 2 }],
    })
    expect(isWorktreeRisky(clean)).toBe(false)
    expect(isWorktreeRisky(dirty)).toBe(true)
    expect(hasAnyWorktreeRisk([clean], false)).toBe(false)
    expect(hasAnyWorktreeRisk([clean, dirty], false)).toBe(true)
    expect(hasAnyWorktreeRisk([clean], true)).toBe(true)
    expect(hasAnyWorktreeRisk(null, false)).toBe(true)
  })

  it('formats localized risk summaries and branch labels', () => {
    expect(
      formatWorktreeRisk({ code: 'uncommitted', summary: '3 uncommitted', count: 3 })
    ).toContain('3')
    expect(formatWorktreeRisk({ code: 'untracked', summary: '1 untracked', count: 1 })).toContain(
      '未跟踪'
    )
    expect(formatWorktreeRisk({ code: 'check_failed', summary: 'Git status check failed' })).toBe(
      'Git status check failed'
    )
    expect(formatWorktreeBranchLabel('studio/task/ui-dev-1')).toBe('task/ui-dev-1')
  })
})
