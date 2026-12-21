import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { AgentNode, RecruitInput, Task } from '../shared/types.ts'
import { shortNodeId } from './db.ts'
import { getProjectGitInfo, runGit, tryGit } from './git-info.ts'
import { ensureTaskStorageDir, resolveDirectory } from './paths.ts'
import { ensureTaskDefaultWorkspace } from './project-task-workspace.ts'

const WORKTREE_GIT_TIMEOUT_MS = 5000
const MAX_SLUG_LENGTH = 48

export interface ManagedWorktreeTarget {
  cwd: string
  branch: string
  baseRef: string
  repoRoot: string
}

export interface RecruitWorkspace {
  id?: string
  cwd: string
  worktree_managed?: boolean
  worktree_branch?: string | null
  worktree_base?: string | null
  worktree_repo_root?: string | null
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

// A linked worktree can be removed independently. Record the main worktree as cleanup anchor.
const mainRepoRoot = (cwd: string): string | null => {
  const commonDir = tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!commonDir) return null
  const listed = tryGit(cwd, ['worktree', 'list', '--porcelain', '-z'])
  const main = listed?.split('\0')[0]
  if (main?.startsWith('worktree ')) return main.slice('worktree '.length)
  const inferred = dirname(commonDir)
  return tryGit(inferred, ['rev-parse', '--path-format=absolute', '--git-common-dir']) === commonDir
    ? inferred
    : null
}

export const createManagedWorktree = (
  directory: string,
  task: Pick<Task, 'id' | 'name' | 'storage_dir'>,
  nodeName: string,
  nodeId: string,
  baseRef?: string
): ManagedWorktreeTarget => {
  const rootDir = tryGit(directory, ['rev-parse', '--show-toplevel'])
  if (!rootDir) {
    throw new Error(
      'Cannot create worktree: target directory is not a git repository. Omit --worktree to run in the directory.'
    )
  }
  const git = getProjectGitInfo(rootDir)
  if (!git.is_git_repo) {
    throw new Error(
      'Cannot create worktree: target directory is not a git repository. Omit --worktree to run in the directory.'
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
  const repoRoot = mainRepoRoot(rootDir) ?? rootDir
  const worktreesRoot = join(ensureTaskStorageDir(task), 'worktrees')
  mkdirSync(worktreesRoot, { recursive: true })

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
  return { cwd: realpathSync(dir), branch, baseRef: recordedBase, repoRoot }
}

// Resolve the actual base directory once, before CLI preflight and worktree creation.
export const resolveRecruitCwd = (
  task: Pick<Task, 'id' | 'storage_dir'>,
  primaryDir: string | undefined,
  rootCwd: string,
  parentCwd: string | undefined,
  input: Pick<RecruitInput, 'cwd' | 'worktree' | 'worktree_repo_root' | 'worktree_base'>
): string => {
  const cwdInput = input.cwd?.trim() ?? ''
  const repoInput = input.worktree_repo_root?.trim() ?? ''
  if (input.worktree_base?.trim() && !input.worktree)
    throw new Error('worktree_base requires worktree')
  if (repoInput && !input.worktree) throw new Error('worktree_repo_root requires worktree')
  if (input.worktree && cwdInput) throw new Error('worktree cannot be combined with cwd')
  if (input.worktree) {
    const base = parentCwd || rootCwd || primaryDir || ensureTaskDefaultWorkspace(task)
    return resolveDirectory(repoInput || base, base)
  }
  if (!cwdInput)
    return resolveDirectory(parentCwd || primaryDir || rootCwd || ensureTaskDefaultWorkspace(task))
  if (isAbsolute(cwdInput)) return resolveDirectory(cwdInput)
  return resolveDirectory(cwdInput, parentCwd || primaryDir || ensureTaskDefaultWorkspace(task))
}

export const resolveRecruitWorkspace = (
  task: Pick<Task, 'id' | 'name' | 'storage_dir'>,
  cwd: string,
  nodeName: string,
  input: Pick<RecruitInput, 'cwd' | 'worktree' | 'worktree_base'>
): RecruitWorkspace => {
  const baseRef = input.worktree_base?.trim() ?? ''
  if (!input.worktree) return { cwd }
  const id = shortNodeId()
  const wt = createManagedWorktree(cwd, task, nodeName, id, baseRef || undefined)
  return {
    id,
    cwd: wt.cwd,
    worktree_managed: true,
    worktree_branch: wt.branch,
    worktree_base: wt.baseRef,
    worktree_repo_root: wt.repoRoot,
  }
}

export const cleanupManagedWorktrees = (
  nodes: readonly Pick<
    AgentNode,
    'id' | 'name' | 'cwd' | 'worktree_managed' | 'worktree_branch' | 'worktree_repo_root'
  >[]
): void => {
  const managed = nodes.filter((node) => node.worktree_managed === true)
  for (const node of managed) {
    try {
      const recorded = node.worktree_repo_root
      const rootDir =
        recorded && tryGit(recorded, ['rev-parse', '--git-common-dir'])
          ? recorded
          : mainRepoRoot(node.cwd)
      if (!rootDir) throw new Error('Cannot locate the worktree repository')
      tryGit(rootDir, ['worktree', 'prune'])
      if (existsSync(node.cwd)) {
        runGit(rootDir, ['worktree', 'remove', '--force', node.cwd], WORKTREE_GIT_TIMEOUT_MS)
      }
      const branch = node.worktree_branch?.trim()
      if (branch && branchExists(rootDir, branch)) {
        runGit(rootDir, ['branch', '-D', branch])
      }
    } catch (error) {
      console.warn(
        `[worktree] Failed to clean up worktree for ${node.name} (${node.id}): ${gitErrorDetail(error)}`
      )
    }
  }
}
