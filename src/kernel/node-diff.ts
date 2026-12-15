import type {
  DiffMode,
  NodeDiffFilePatch,
  NodeDiffFileSummary,
  NodeDiffSummary,
} from '../shared/types.ts'
import {
  countLines,
  countPatchStats,
  EMPTY_TREE_SHA,
  gitIndexMtime,
  MAX_PATCH_BYTES,
  MAX_PATCH_LINES,
  parseNameStatusZ,
  parseNumstatZ,
  parsePorcelainZ,
  probePrUrl,
  readUntrackedPatch,
  readUntrackedStats,
  resolveSafeRepoPath,
  runReadonlyGit,
} from './node-diff-git.ts'
import type { StudioService } from './service.ts'

const REPO_CACHE_MS = 20_000
const NON_GIT_CACHE_MS = 60_000

interface RepoContext {
  isGitRepo: boolean
  headSha: string | null
  branch: string | null
  baseRef: string | null
  mergeBase: string | null
  canCompareBase: boolean
  indexMtime: number
}

interface CachedSummary {
  summary: NodeDiffSummary
  indexMtime: number
}

const emptySummary = (
  nodeId: string,
  cwd: string,
  mode: DiffMode,
  isGitRepo: boolean
): NodeDiffSummary => ({
  node_id: nodeId,
  cwd,
  is_git_repo: isGitRepo,
  mode,
  can_compare_base: false,
  branch: null,
  base_ref: null,
  head_sha: null,
  files: [],
  total_added: 0,
  total_deleted: 0,
  pr_url: null,
  cached_at: Date.now(),
})

export class NodeDiffService {
  private readonly cache = new Map<string, CachedSummary>()
  private readonly nonGitCache = new Map<string, { cwd: string; at: number }>()
  private readonly repoContexts = new Map<string, { cwd: string; at: number; ctx: RepoContext }>()

  constructor(private readonly service: StudioService) {}

  private async resolveContext(nodeId: string, cwd: string, force: boolean): Promise<RepoContext> {
    const cached = this.repoContexts.get(nodeId)
    if (!force && cached && cached.cwd === cwd && Date.now() - cached.at < REPO_CACHE_MS) {
      return cached.ctx
    }
    const top = await runReadonlyGit(cwd, ['rev-parse', '--show-toplevel'])
    if (top.code !== 0) {
      const ctx: RepoContext = {
        isGitRepo: false,
        headSha: null,
        branch: null,
        baseRef: null,
        mergeBase: null,
        canCompareBase: false,
        indexMtime: 0,
      }
      this.repoContexts.set(nodeId, { cwd, at: Date.now(), ctx })
      return ctx
    }
    const [headRes, branchRes, upstreamRes, indexMtime] = await Promise.all([
      runReadonlyGit(cwd, ['rev-parse', '--verify', 'HEAD']),
      runReadonlyGit(cwd, ['branch', '--show-current']),
      runReadonlyGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
      gitIndexMtime(cwd),
    ])
    const headSha = headRes.code === 0 ? headRes.stdout.trim() || null : null
    const branch = branchRes.stdout.trim() || (headSha ? headSha.slice(0, 7) : null)
    const upstream = upstreamRes.code === 0 ? upstreamRes.stdout.trim() : ''
    const ctx: RepoContext = {
      isGitRepo: true,
      headSha,
      branch,
      baseRef: upstream || null,
      mergeBase: null,
      canCompareBase: false,
      indexMtime,
    }
    this.repoContexts.set(nodeId, { cwd, at: Date.now(), ctx })
    return ctx
  }

  private async resolveBase(
    cwd: string,
    worktreeBase: string | null,
    ctx: RepoContext
  ): Promise<RepoContext> {
    const baseRef = worktreeBase?.trim() || ctx.baseRef
    if (!baseRef || !ctx.headSha) return { ...ctx, baseRef, canCompareBase: false, mergeBase: null }
    if (!worktreeBase?.trim() && ctx.mergeBase) return { ...ctx, baseRef, canCompareBase: true }
    const mb = await runReadonlyGit(cwd, ['merge-base', 'HEAD', baseRef])
    const mergeBase = mb.code === 0 ? mb.stdout.trim() || null : null
    return { ...ctx, baseRef, mergeBase, canCompareBase: mergeBase !== null }
  }

  private async collectFiles(
    cwd: string,
    target: string
  ): Promise<{
    files: NodeDiffFileSummary[]
    hasRemote: boolean
  }> {
    const [statusRes, numstatRes, nameRes, remoteRes] = await Promise.all([
      runReadonlyGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
      runReadonlyGit(cwd, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--numstat',
        '-z',
        target,
        '--',
      ]),
      runReadonlyGit(cwd, ['diff', '--no-ext-diff', '--name-status', '-z', target, '--']),
      runReadonlyGit(cwd, ['remote']),
    ])
    if (statusRes.timedOut || numstatRes.timedOut) throw new Error('Git 查询超时')
    const statusEntries = parsePorcelainZ(statusRes.stdout)
    const numstats = parseNumstatZ(numstatRes.stdout)
    const nameStatuses = parseNameStatusZ(nameRes.stdout)
    const byPath = new Map<string, NodeDiffFileSummary>()
    for (const entry of statusEntries) {
      if (!entry.untracked && !nameStatuses.has(entry.path)) {
        nameStatuses.set(entry.path, { status: entry.status, oldPath: entry.oldPath })
      }
    }
    for (const [path, meta] of nameStatuses) {
      const stat = numstats.get(path) ?? { added: 0, deleted: 0, binary: false }
      byPath.set(path, {
        path,
        old_path: meta.oldPath,
        status: meta.status,
        added: stat.added,
        deleted: stat.deleted,
        binary: stat.binary,
        untracked: false,
      })
    }
    for (const entry of statusEntries) {
      if (!entry.untracked) continue
      const safe = resolveSafeRepoPath(cwd, entry.path)
      const untrackedStat = safe?.exists
        ? readUntrackedStats(safe.absPath)
        : { binary: true, added: 0, tooLarge: false }
      byPath.set(entry.path, {
        path: entry.path,
        old_path: null,
        status: 'untracked',
        added: untrackedStat.added,
        deleted: 0,
        binary: untrackedStat.binary,
        untracked: true,
        ...(untrackedStat.tooLarge ? { too_large: true } : {}),
      })
    }
    return {
      files: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
      hasRemote: Boolean(remoteRes.stdout.trim()),
    }
  }

  async summary(
    nodeId: string,
    mode: DiffMode = 'workspace',
    force = false
  ): Promise<NodeDiffSummary> {
    const node = this.service.requireNode(nodeId)
    const cwd = node.cwd
    const cacheKey = `${nodeId}\0${mode}`

    if (!force) {
      const nonGit = this.nonGitCache.get(nodeId)
      if (nonGit && nonGit.cwd === cwd && Date.now() - nonGit.at < NON_GIT_CACHE_MS) {
        return emptySummary(nodeId, cwd, mode, false)
      }
      const hit = this.cache.get(cacheKey)
      if (hit && Date.now() - hit.summary.cached_at < REPO_CACHE_MS) {
        const indexMtime = await gitIndexMtime(cwd)
        if (hit.indexMtime === indexMtime) return hit.summary
      }
    }

    const rawCtx = await this.resolveContext(nodeId, cwd, force)
    if (!rawCtx.isGitRepo) {
      this.nonGitCache.set(nodeId, { cwd, at: Date.now() })
      return emptySummary(nodeId, cwd, mode, false)
    }

    try {
      const ctx = await this.resolveBase(cwd, node.worktree_base ?? null, rawCtx)
      const target =
        mode === 'base' && ctx.mergeBase ? ctx.mergeBase : (ctx.headSha ?? EMPTY_TREE_SHA)
      const { files, hasRemote } = await this.collectFiles(cwd, target)
      const prUrl = hasRemote ? await probePrUrl(cwd) : null
      const summary: NodeDiffSummary = {
        node_id: nodeId,
        cwd,
        is_git_repo: true,
        mode,
        can_compare_base: ctx.canCompareBase,
        branch: ctx.branch,
        base_ref: ctx.baseRef,
        head_sha: ctx.headSha,
        files,
        total_added: files.reduce((sum, f) => sum + f.added, 0),
        total_deleted: files.reduce((sum, f) => sum + f.deleted, 0),
        pr_url: prUrl,
        cached_at: Date.now(),
      }
      this.cache.set(cacheKey, { summary, indexMtime: ctx.indexMtime })
      return summary
    } catch (error) {
      const previous = this.cache.get(cacheKey)?.summary
      const message = error instanceof Error ? error.message : 'Git 查询失败'
      if (previous) return { ...previous, stale: true, error: message }
      return { ...emptySummary(nodeId, cwd, mode, true), error: message }
    }
  }

  async filePatch(
    nodeId: string,
    path: string,
    mode: DiffMode = 'workspace'
  ): Promise<NodeDiffFilePatch> {
    const node = this.service.requireNode(nodeId)
    const safe = resolveSafeRepoPath(node.cwd, path)
    if (!safe) throw new Error('Invalid path: must stay inside the node working directory')
    const base: NodeDiffFilePatch = {
      node_id: nodeId,
      path,
      old_path: null,
      status: 'modified',
      patch: '',
      binary: false,
      too_large: false,
      truncated: false,
      added: 0,
      deleted: 0,
    }
    const ctx = await this.resolveContext(nodeId, node.cwd, false)
    if (!ctx.isGitRepo) return base
    const resolved = await this.resolveBase(node.cwd, node.worktree_base ?? null, ctx)
    const target =
      mode === 'base' && resolved.mergeBase
        ? resolved.mergeBase
        : (resolved.headSha ?? EMPTY_TREE_SHA)

    const others = await runReadonlyGit(node.cwd, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      path,
    ])
    if (others.code === 0 && others.stdout.split('\0').includes(path)) {
      return readUntrackedPatch(safe.absPath, base)
    }

    const nameRes = await runReadonlyGit(node.cwd, [
      'diff',
      '--name-status',
      '-z',
      target,
      '--',
      path,
    ])
    const meta = parseNameStatusZ(nameRes.stdout).get(path)
    const diffRes = await runReadonlyGit(node.cwd, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--unified=3',
      target,
      '--',
      path,
    ])
    const patch = diffRes.stdout
    const status = meta?.status ?? 'modified'
    const oldPath = meta?.oldPath ?? null
    if (/^Binary files /m.test(patch) || patch.includes('GIT binary patch')) {
      return { ...base, status, old_path: oldPath, binary: true }
    }
    const tooLarge =
      Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES || countLines(patch) > MAX_PATCH_LINES
    const stats = countPatchStats(patch)
    return {
      ...base,
      status,
      old_path: oldPath,
      patch: tooLarge ? '' : patch,
      too_large: tooLarge,
      added: stats.added,
      deleted: stats.deleted,
    }
  }
}
