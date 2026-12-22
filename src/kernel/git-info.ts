import { execFileSync } from 'node:child_process'
import type { ProjectGitInfo } from '../shared/types.ts'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'
import { resolveDirectory } from './paths.ts'

export const GIT_TIMEOUT_MS = 3000

export const runGit = (cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): string =>
  execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Repository config can run programs (fsmonitor, diff drivers): never hand them Studio tokens.
    env: { ...auxiliaryProcessEnv(process.env), GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
  })

export const tryGit = (cwd: string, args: string[]): string | null => {
  try {
    return runGit(cwd, args).trim()
  } catch {
    return null
  }
}

export const getProjectGitInfo = (rootDir: string): ProjectGitInfo => {
  const empty = { is_git_repo: false, has_commits: false, current_branch: null, branches: [] }
  if (!rootDir) return empty
  const cwd = resolveDirectory(rootDir)
  if (tryGit(cwd, ['rev-parse', '--is-inside-work-tree']) !== 'true') return empty
  const hasCommits = Boolean(tryGit(cwd, ['rev-parse', '--verify', 'HEAD']))
  const branch = tryGit(cwd, ['branch', '--show-current'])
  const refs = tryGit(cwd, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads'])
  return {
    is_git_repo: true,
    has_commits: hasCommits,
    current_branch: branch || null,
    branches: refs ? refs.split(/\r?\n/).filter(Boolean) : [],
  }
}
