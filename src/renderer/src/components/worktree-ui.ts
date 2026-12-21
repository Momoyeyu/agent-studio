import type {
  AgentNode,
  ManagedWorktreeInfo,
  ProjectGitInfo,
  WorktreeRiskCode,
  WorktreeRiskItem,
} from '../../../shared/types.ts'

export const canOfferWorktree = (gitInfo: ProjectGitInfo | null | undefined): boolean =>
  Boolean(gitInfo?.is_git_repo && gitInfo.has_commits)

export const resolveRecruitWorktreeInput = (
  enabled: boolean,
  baseRef: string,
  targetDir?: string | null
): {
  worktree: boolean
  worktree_base: string | null
  cwd?: string
  worktree_repo_root?: string
} => ({
  worktree: enabled,
  worktree_base: enabled ? baseRef.trim() || null : null,
  ...(targetDir && (enabled ? { worktree_repo_root: targetDir } : { cwd: targetDir })),
})

type NodeRef = Pick<AgentNode, 'id' | 'parent_id' | 'task_id' | 'worktree_managed'>

export const collectSubtreeNodes = <T extends NodeRef>(
  nodes: readonly T[],
  taskId: string,
  rootNodeId: string
): T[] => {
  const childrenByParent = new Map<string, T[]>()
  let root: T | null = null
  for (const node of nodes) {
    if (node.task_id !== taskId) continue
    if (node.id === rootNodeId) root = node
    if (!node.parent_id) continue
    const siblings = childrenByParent.get(node.parent_id)
    if (siblings) siblings.push(node)
    else childrenByParent.set(node.parent_id, [node])
  }
  if (!root) return []
  const result: T[] = []
  const queue: T[] = [root]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || visited.has(current.id)) continue
    visited.add(current.id)
    result.push(current)
    for (const child of childrenByParent.get(current.id) ?? []) queue.push(child)
  }
  return result
}

export const getManagedWorktreeNodes = <T extends NodeRef>(nodes: readonly T[]): T[] =>
  nodes.filter((node) => node.worktree_managed === true)

const formatRiskCount = (risk: WorktreeRiskItem, unit: string): string =>
  typeof risk.count === 'number' && risk.count > 0 ? `${risk.count} ${unit}` : ''

const RISK_FORMATTERS: Record<WorktreeRiskCode, (risk: WorktreeRiskItem) => string> = {
  uncommitted: (risk) => formatRiskCount(risk, '个已跟踪文件有未提交修改') || '有未提交的修改',
  untracked: (risk) => formatRiskCount(risk, '个未跟踪文件') || '有未跟踪文件',
  unmerged: (risk) => `有未合并到基线的提交${formatRiskCount(risk, '个提交') || ''}`,
  unpushed: (risk) => `有未推送的本地提交${formatRiskCount(risk, '个提交') || ''}`,
  check_failed: (risk) => risk.summary || '无法检查工作区状态',
}

export const formatWorktreeRisk = (risk: WorktreeRiskItem): string =>
  RISK_FORMATTERS[risk.code]?.(risk) ?? risk.summary

export const isWorktreeRisky = (worktree: ManagedWorktreeInfo): boolean =>
  !worktree.is_clean || worktree.risks.length > 0

export const hasAnyWorktreeRisk = (
  worktrees: readonly ManagedWorktreeInfo[] | null,
  inspectFailed: boolean
): boolean => inspectFailed || worktrees === null || worktrees.some(isWorktreeRisky)

export const formatWorktreeBranchLabel = (branch: string): string =>
  branch.replace(/^studio\//, '') || branch
