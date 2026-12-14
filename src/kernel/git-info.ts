import { execFileSync } from 'node:child_process'
import type { ProjectGitInfo } from '../shared/types.ts'

export const GIT_TIMEOUT_MS = 3000

export const runGit = (cwd: string, args: string[], timeoutMs: number = GIT_TIMEOUT_MS): string =>
  execFileSync('git', args, {
    cwd,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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
  const isGitRepo = tryGit(rootDir, ['rev-parse', '--is-inside-work-tree']) === 'true'
  if (!isGitRepo) return { is_git_repo: false, has_commits: false, current_branch: null }
  const hasCommits = Boolean(tryGit(rootDir, ['rev-parse', '--verify', 'HEAD']))
  const branch = tryGit(rootDir, ['branch', '--show-current'])
  return { is_git_repo: true, has_commits: hasCommits, current_branch: branch || null }
}
