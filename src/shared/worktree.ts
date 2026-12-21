export interface NodeWorktreeFields {
  worktree_managed?: boolean | null
  worktree_branch?: string | null
  worktree_base?: string | null
  worktree_repo_root?: string | null
}

export type WorktreeRiskCode =
  | 'uncommitted'
  | 'untracked'
  | 'unmerged'
  | 'unpushed'
  | 'check_failed'

export interface WorktreeRiskItem {
  code: WorktreeRiskCode
  summary: string
  count?: number
}

export interface ManagedWorktreeInfo {
  node_id: string
  name: string
  path: string
  branch: string
  base_ref: string | null
  exists_on_disk: boolean
  is_clean: boolean
  risks: WorktreeRiskItem[]
}

export interface WorktreeInspectResult {
  worktrees: ManagedWorktreeInfo[]
}

export interface ProjectGitInfo {
  is_git_repo: boolean
  has_commits: boolean
  current_branch: string | null
  branches: string[]
}

export interface ProjectTaskSummaryReport {
  id: string
  title: string
  node_name: string
  excerpt: string
  created_at: number
}

export interface ProjectTaskSummary {
  id: string
  name: string
  is_current: boolean
  node_count: number
  active_count: number
  unread_count: number
  pending_interaction_count: number
  escalated_count: number
  cwd: string
  latest_report: ProjectTaskSummaryReport | null
  updated_at: number
}

export interface ProjectTaskListResult {
  project: { id: string; name: string; root_dir: string } | null
  current_task_id: string | null
  tasks: ProjectTaskSummary[]
}
