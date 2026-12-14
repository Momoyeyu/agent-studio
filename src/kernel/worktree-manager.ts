import { existsSync } from 'node:fs'
import type {
  AgentNode,
  ManagedWorktreeInfo,
  WorktreeInspectResult,
  WorktreeRiskItem,
} from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { runGit, tryGit } from './git-info.ts'

const parseCount = (raw: string | null): number => {
  const n = Number(raw ?? '0')
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

const inspectStatusEntries = (cwd: string, risks: WorktreeRiskItem[]): boolean => {
  const raw = runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const entries = raw.split('\0').filter(Boolean)
  let tracked = 0
  let untracked = 0
  for (const entry of entries) {
    if (entry.startsWith('??')) untracked += 1
    else tracked += 1
  }
  if (tracked > 0) {
    risks.push({
      code: 'uncommitted',
      summary: `${tracked} uncommitted change(s) in tracked files`,
      count: tracked,
    })
  }
  if (untracked > 0) {
    risks.push({
      code: 'untracked',
      summary: `${untracked} untracked file(s)`,
      count: untracked,
    })
  }
  return true
}

const inspectCommits = (node: AgentNode, cwd: string, risks: WorktreeRiskItem[]): void => {
  const baseRef = node.worktree_base?.trim() || null
  let unmerged = 0
  if (baseRef) {
    if (!tryGit(cwd, ['rev-parse', '--verify', `${baseRef}^{commit}`])) {
      risks.push({ code: 'check_failed', summary: `Base ref not found: ${baseRef}` })
    } else {
      unmerged = parseCount(tryGit(cwd, ['rev-list', '--count', `${baseRef}..HEAD`]))
      if (unmerged > 0) {
        risks.push({
          code: 'unmerged',
          summary: `Branch has ${unmerged} commit(s) not in ${baseRef}`,
          count: unmerged,
        })
      }
    }
  }
  const upstream = tryGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])
  const unpushed = upstream
    ? parseCount(tryGit(cwd, ['rev-list', '--count', '@{u}..HEAD']))
    : unmerged
  if (unpushed > 0) {
    risks.push({
      code: 'unpushed',
      summary: upstream
        ? `${unpushed} unpushed commit(s) ahead of ${upstream}`
        : `${unpushed} local commit(s) with no upstream branch`,
      count: unpushed,
    })
  }
}

export const inspectNodeWorktree = (node: AgentNode): ManagedWorktreeInfo => {
  const info: ManagedWorktreeInfo = {
    node_id: node.id,
    name: node.name,
    path: node.cwd,
    branch: node.worktree_branch ?? '',
    base_ref: node.worktree_base ?? null,
    exists_on_disk: existsSync(node.cwd),
    is_clean: false,
    risks: [],
  }
  if (!info.exists_on_disk) {
    info.is_clean = true
    return info
  }
  try {
    inspectStatusEntries(node.cwd, info.risks)
    inspectCommits(node, node.cwd, info.risks)
    info.is_clean = info.risks.length === 0
  } catch (error) {
    info.risks.push({
      code: 'check_failed',
      summary: `Git status check failed: ${error instanceof Error ? error.message : String(error)}`,
    })
    info.is_clean = false
  }
  return info
}

export const inspectManagedWorktrees = (
  db: StudioDb,
  taskId: string,
  nodeIds?: readonly string[]
): WorktreeInspectResult => {
  const selected = nodeIds ? new Set(nodeIds) : null
  const worktrees = db
    .listNodes(taskId)
    .filter((node) => node.worktree_managed && (!selected || selected.has(node.id)))
    .map(inspectNodeWorktree)
  return { worktrees }
}
