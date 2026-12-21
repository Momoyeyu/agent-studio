import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { ManagedWorktreeInfo, WorktreeInspectResult } from '../../src/shared/types.ts'

const MASTER: CallerContext = { isMaster: true, node: null }

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Contract Test',
      '-c',
      'user.email=contract-test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim()

const createHarness = () => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const rpc = (method: string, body: Record<string, unknown> = {}, ctx: CallerContext = MASTER) =>
    dispatchRpc(method, body, ctx, { service, broadcast: () => {} })
  return { db, service, rpc }
}

const commitFile = (cwd: string, name: string, content: string, message: string) => {
  writeFileSync(join(cwd, name), content, 'utf8')
  git(cwd, 'add', name)
  git(cwd, 'commit', '-m', message)
}

describe('project.gitInfo contract', () => {
  it('reports non-git, empty, committed, and detached HEAD repositories accurately', async () => {
    const h = createHarness()

    const plainDir = makeDir('studio-nongit-')
    const plainProject = h.service.createProject({ name: 'plain', root_dir: plainDir })
    expect(h.service.getProjectGitInfo(plainProject.id)).toEqual({
      is_git_repo: false,
      has_commits: false,
      current_branch: null,
      branches: [],
    })

    const emptyDir = makeDir('studio-emptygit-')
    git(emptyDir, 'init', '-b', 'main')
    const emptyProject = h.service.createProject({ name: 'empty', root_dir: emptyDir })
    expect(await h.rpc('project.gitInfo', { project_id: emptyProject.id })).toEqual({
      is_git_repo: true,
      has_commits: false,
      current_branch: 'main',
      branches: [],
    })

    const repoDir = makeDir('studio-git-')
    git(repoDir, 'init', '-b', 'main')
    commitFile(repoDir, 'README.md', '# demo\n', 'initial commit')
    const repoProject = h.service.createProject({ name: 'repo', root_dir: repoDir })
    expect(await h.rpc('project.gitInfo', { project_id: repoProject.id })).toEqual({
      is_git_repo: true,
      has_commits: true,
      current_branch: 'main',
      branches: ['main'],
    })

    git(repoDir, 'checkout', '-b', 'feat/wave1')
    expect(h.service.getProjectGitInfo(repoProject.id).current_branch).toBe('feat/wave1')
    expect(await h.rpc('dir.gitInfo', { dir: repoDir })).toMatchObject({
      current_branch: 'feat/wave1',
      branches: ['feat/wave1', 'main'],
    })
    await expect(h.rpc('dir.gitInfo', { dir: join(repoDir, 'missing') })).rejects.toThrow(
      /Directory/
    )
    await expect(h.rpc('dir.gitInfo', { dir: '' })).rejects.toThrow(/Directory/)

    git(repoDir, 'checkout', '--detach', 'HEAD')
    expect(await h.rpc('project.gitInfo', { project_id: repoProject.id })).toEqual({
      is_git_repo: true,
      has_commits: true,
      current_branch: null,
      branches: ['feat/wave1', 'main'],
    })
  })
})

describe('worktree.inspect contract', () => {
  it('classifies clean, dirty, untracked, unmerged/unpushed, missing base, and deleted worktrees', async () => {
    const h = createHarness()
    const repoDir = makeDir('studio-wt-repo-')
    const remoteDir = join(makeDir('studio-wt-remote-'), 'origin.git')
    const wtRoot = makeDir('studio-wt-checkouts-')
    git(repoDir, 'init', '-b', 'main')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    commitFile(repoDir, 'README.md', '# base\n', 'base readme')
    commitFile(repoDir, 'src/index.ts', 'export const v = 1\n', 'base index')
    git(repoDir, 'init', '--bare', remoteDir)
    git(repoDir, 'remote', 'add', 'origin', remoteDir)

    const project = h.service.createProject({ name: 'wt-project', root_dir: repoDir })
    const { task, root } = await h.service.createTask({
      project_id: project.id,
      name: 'wt-task',
      preset_id: 'claude',
    })

    const addManagedNode = async (name: string, baseRef: string | null = 'main') => {
      const wtPath = join(realpathSync(wtRoot), name)
      git(repoDir, 'worktree', 'add', '-b', name, wtPath, 'main')
      const node = await h.service.recruit({
        task_id: task.id,
        parent_id: root.id,
        name,
        preset_id: 'codex',
        cwd: wtPath,
        start: false,
      })
      h.db
        .prepare(
          'UPDATE nodes SET worktree_managed = 1, worktree_branch = ?, worktree_base = ? WHERE id = ?'
        )
        .run(name, baseRef, node.id)
      return { node, wtPath }
    }

    const clean = await addManagedNode('wt-clean')

    const dirty = await addManagedNode('wt-dirty')
    writeFileSync(join(dirty.wtPath, 'README.md'), '# modified\n', 'utf8')
    writeFileSync(join(dirty.wtPath, 'src/index.ts'), 'export const v = 2\n', 'utf8')

    const untracked = await addManagedNode('wt-untracked')
    writeFileSync(join(untracked.wtPath, 'notes.txt'), 'scratch\n', 'utf8')
    mkdirSync(join(untracked.wtPath, 'tmp'), { recursive: true })
    writeFileSync(join(untracked.wtPath, 'tmp', 'debug.log'), 'log\n', 'utf8')

    const localCommits = await addManagedNode('wt-local-commits')
    commitFile(localCommits.wtPath, 'feature.ts', 'export const f = 1\n', 'feat: local work')

    const upstream = await addManagedNode('wt-upstream')
    git(upstream.wtPath, 'push', '-u', 'origin', 'wt-upstream')
    commitFile(upstream.wtPath, 'a.ts', 'export const a = 1\n', 'feat: commit a')
    commitFile(upstream.wtPath, 'b.ts', 'export const b = 2\n', 'feat: commit b')

    const missingBase = await addManagedNode('wt-missing-base', 'refs/heads/no-such-base')

    const deleted = await addManagedNode('wt-deleted')
    rmSync(deleted.wtPath, { recursive: true, force: true })

    const unmanaged = await h.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'plain-worker',
      preset_id: 'codex',
      cwd: repoDir,
      start: false,
    })

    const inspectAll = async () => {
      const res = (await h.rpc('worktree.inspect', { task_id: task.id })) as WorktreeInspectResult
      return new Map(res.worktrees.map((w) => [w.name, w]))
    }

    const byName = await inspectAll()
    expect([...byName.keys()].sort()).toEqual(
      [
        'wt-clean',
        'wt-dirty',
        'wt-untracked',
        'wt-local-commits',
        'wt-upstream',
        'wt-missing-base',
        'wt-deleted',
      ].sort()
    )

    const expectRisks = (
      info: ManagedWorktreeInfo | undefined,
      expected: Record<string, number | undefined>
    ) => {
      expect(info).toBeDefined()
      expect(info?.exists_on_disk).toBe(true)
      expect(info?.is_clean).toBe(Object.keys(expected).length === 0)
      const actual = Object.fromEntries((info?.risks ?? []).map((r) => [r.code, r.count]))
      expect(actual).toEqual(expected)
    }

    expectRisks(byName.get('wt-clean'), {})
    expect(byName.get('wt-clean')).toMatchObject({
      node_id: clean.node.id,
      branch: 'wt-clean',
      base_ref: 'main',
      path: clean.wtPath,
    })
    expectRisks(byName.get('wt-dirty'), { uncommitted: 2 })
    expectRisks(byName.get('wt-untracked'), { untracked: 2 })
    expectRisks(byName.get('wt-local-commits'), { unmerged: 1, unpushed: 1 })
    expectRisks(byName.get('wt-upstream'), { unmerged: 2, unpushed: 2 })

    const missing = byName.get('wt-missing-base')
    expect(missing?.node_id).toBe(missingBase.node.id)
    expect(missing?.is_clean).toBe(false)
    expect(missing?.risks.map((r) => r.code)).toEqual(['check_failed'])
    expect(missing?.risks[0]?.summary).toContain('refs/heads/no-such-base')

    expect(byName.get('wt-deleted')).toEqual({
      node_id: deleted.node.id,
      name: 'wt-deleted',
      path: deleted.wtPath,
      branch: 'wt-deleted',
      base_ref: 'main',
      exists_on_disk: false,
      is_clean: true,
      risks: [],
    })

    git(upstream.wtPath, 'push')
    const afterPush = await inspectAll()
    expectRisks(afterPush.get('wt-upstream'), { unmerged: 2 })

    const filtered = h.service.inspectWorktrees(task.id, [clean.node.id, unmanaged.id, root.id])
    expect(filtered.worktrees.map((w) => w.node_id)).toEqual([clean.node.id])
  })
})
