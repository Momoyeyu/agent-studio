import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { AgentNode, Project, RecruitInput, Task } from '../shared/types.ts'
import { shortNodeId } from './db.ts'
import { getProjectGitInfo, runGit, tryGit } from './git-info.ts'

const WORKTREE_GIT_TIMEOUT_MS = 5000
const MAX_SLUG_LENGTH = 48

export interface ManagedWorktreeTarget {
  cwd: string
  branch: string
  baseRef: string
}

export interface RecruitWorkspace {
  id?: string
  cwd: string
  worktree_managed?: boolean
  worktree_branch?: string | null
  worktree_base?: string | null
}

const slugify = (value: string, fallback: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '') || fallback

const branchExists = (rootDir: string, branch: string): boolean =>
  tryGit(rootDir, ['rev-parse', '--verify', `refs/heads/${branch}`]) !== null

const allocateWorktreeNames = (
  rootDir: string,
  worktreesRoot: string,
  leaf: string,
  branchBase: string
): { dir: string; branch: string } => {
  for (let suffix = 1; suffix <= 1000; suffix++) {
    const tail = suffix === 1 ? leaf : `${leaf}-${suffix}`
    const branch = suffix === 1 ? branchBase : `${branchBase}-${suffix}`
    const dir = join(worktreesRoot, tail)
    if (!existsSync(dir) && !branchExists(rootDir, branch)) return { dir, branch }
  }
  throw new Error(`Cannot allocate unique worktree name for ${leaf}`)
}

const gitErrorDetail = (error: unknown): string => {
  if (error && typeof error === 'object' && 'stderr' in error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim()
    if (stderr) return stderr
  }
  return error instanceof Error ? error.message : String(error)
}

export const createManagedWorktree = (
  project: Pick<Project, 'root_dir'>,
  task: Pick<Task, 'id' | 'name'>,
  nodeName: string,
  nodeId: string,
  baseRef?: string
): ManagedWorktreeTarget => {
  const rootDir = project.root_dir
  const git = getProjectGitInfo(rootDir)
  if (!git.is_git_repo) {
    throw new Error(
      'Cannot create worktree: project is not a git repository. Omit --worktree to run in the project directory.'
    )
  }
  if (!git.has_commits) {
    throw new Error(
      'Cannot create worktree: git repository has no commits yet. Commit first or omit --worktree.'
    )
  }
  const requestedBase = baseRef?.trim() ?? ''
  if (requestedBase.startsWith('-')) throw new Error(`Base ref not found: ${requestedBase}`)
  const baseCommit = tryGit(rootDir, [
    'rev-parse',
    '--verify',
    `${requestedBase || 'HEAD'}^{commit}`,
  ])
  if (!baseCommit) throw new Error(`Base ref not found: ${requestedBase}`)
  const recordedBase = requestedBase || git.current_branch || baseCommit

  const shortId = nodeId.replace(/^n-/, '') || nodeId
  const leaf = `${slugify(nodeName, 'node')}-${shortId}`
  const branchBase = `studio/${slugify(task.name, 'task')}/${leaf}`
  const studioDir = join(rootDir, '.agent-studio')
  const worktreesRoot = join(studioDir, 'tasks', task.id, 'worktrees')
  mkdirSync(worktreesRoot, { recursive: true })
  const gitignorePath = join(studioDir, '.gitignore')
  if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, '*\n', 'utf8')

  const { dir, branch } = allocateWorktreeNames(rootDir, worktreesRoot, leaf, branchBase)
  try {
    runGit(rootDir, ['worktree', 'add', '-b', branch, dir, baseCommit], WORKTREE_GIT_TIMEOUT_MS)
  } catch (error) {
    const detail = gitErrorDetail(error)
    tryGit(rootDir, ['worktree', 'prune'])
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort removal of a partially created worktree directory
    }
    if (!/already exists/i.test(detail) && branchExists(rootDir, branch)) {
      tryGit(rootDir, ['branch', '-D', branch])
    }
    throw new Error(`Cannot create worktree: ${detail}`)
  }
  return { cwd: realpathSync(dir), branch, baseRef: recordedBase }
}

// Effective cwd for a recruit before any managed worktree exists (`undefined` for `--worktree`,
// whose directory is only created later by `resolveRecruitWorkspace`).
export const resolveRecruitCwd = (
  project: Pick<Project, 'root_dir'>,
  parentCwd: string,
  input: Pick<RecruitInput, 'cwd' | 'worktree'>
): string | undefined => {
  if (input.worktree) return undefined
  const cwdInput = input.cwd?.trim() ?? ''
  if (!cwdInput) return parentCwd
  const target = isAbsolute(cwdInput) ? cwdInput : resolve(project.root_dir, cwdInput)
  return realpathSync(resolve(target))
}

export const resolveRecruitWorkspace = (
  project: Pick<Project, 'root_dir'>,
  task: Pick<Task, 'id' | 'name'>,
  parent: Pick<AgentNode, 'cwd'>,
  nodeName: string,
  input: Pick<RecruitInput, 'cwd' | 'worktree' | 'worktree_base'>
): RecruitWorkspace => {
  const cwdInput = input.cwd?.trim() ?? ''
  const baseRef = input.worktree_base?.trim() ?? ''
  if (baseRef && !input.worktree) throw new Error('worktree_base requires worktree')
  if (input.worktree && cwdInput) throw new Error('worktree cannot be combined with cwd')
  if (!input.worktree) return { cwd: resolveRecruitCwd(project, parent.cwd, input) ?? parent.cwd }
  const id = shortNodeId()
  const wt = createManagedWorktree(project, task, nodeName, id, baseRef || undefined)
  return {
    id,
    cwd: wt.cwd,
    worktree_managed: true,
    worktree_branch: wt.branch,
    worktree_base: wt.baseRef,
  }
}

export const cleanupManagedWorktrees = (
  projectRootDir: string,
  nodes: readonly Pick<AgentNode, 'id' | 'name' | 'cwd' | 'worktree_managed' | 'worktree_branch'>[]
): void => {
  const managed = nodes.filter((node) => node.worktree_managed === true)
  if (managed.length === 0 || !getProjectGitInfo(projectRootDir).is_git_repo) return
  tryGit(projectRootDir, ['worktree', 'prune'])
  for (const node of managed) {
    try {
      if (existsSync(node.cwd)) {
        runGit(projectRootDir, ['worktree', 'remove', '--force', node.cwd], WORKTREE_GIT_TIMEOUT_MS)
      }
      const branch = node.worktree_branch?.trim()
      if (branch && branchExists(projectRootDir, branch)) {
        runGit(projectRootDir, ['branch', '-D', branch])
      }
    } catch (error) {
      console.warn(
        `[worktree] Failed to clean up worktree for ${node.name} (${node.id}): ${gitErrorDetail(error)}`
      )
    }
  }
}
