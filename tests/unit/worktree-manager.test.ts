import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { resolveTaskStorageDir } from '../../src/kernel/paths.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import {
  cleanupManagedWorktrees,
  createManagedWorktree,
} from '../../src/kernel/worktree-lifecycle.ts'
import { inspectNodeWorktree } from '../../src/kernel/worktree-manager.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const dbs: StudioDb[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const db of dbs.splice(0)) {
    try {
      db.close()
    } catch {
      // already closed by the test
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      execFileSync('git', ['-C', dir, 'worktree', 'prune'], { stdio: 'ignore' })
    } catch {
      // not a git repo
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeTempDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    [
      '-c',
      'init.defaultBranch=main',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }
  ).trim()

// Git for Windows may expand short names and return forward slashes. Compare the
// actual directory on disk, including the expected main repository for linked worktrees.
const expectRepoRoot = (actual: string | null | undefined, expected: string) => {
  expect(actual).toBeTruthy()
  expect(realpathSync.native(actual!)).toBe(realpathSync.native(expected))
}

const initRepo = (prefix = 'studio-wt-repo-'): string => {
  const dir = makeTempDir(prefix)
  git(dir, 'init', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), '# demo\n', 'utf8')
  git(dir, 'add', 'README.md')
  git(dir, 'commit', '-m', 'initial')
  return dir
}

const createHarness = (rootDir: string, dbPath = ':memory:') => {
  const db = new StudioDb(dbPath)
  dbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  const started: string[] = []
  const stopped: string[] = []
  pty.start = async (nodeId: string) => {
    started.push(nodeId)
  }
  pty.stop = async (nodeId: string) => {
    stopped.push(nodeId)
  }
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'demo', root_dir: rootDir })
  return { db, pty, service, project, started, stopped }
}

const branchExists = (cwd: string, branch: string): boolean => {
  try {
    git(cwd, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`)
    return true
  } catch {
    return false
  }
}

describe('createManagedWorktree', () => {
  it('rejects non-git projects, empty repositories, and missing base refs', () => {
    const nonGit = makeTempDir('studio-wt-nongit-')
    const task = { id: 't-1', name: 'Task One' }
    expect(() => createManagedWorktree(nonGit, task, 'Worker', 'n-1234abcd')).toThrow(
      'Cannot create worktree: target directory is not a git repository. Omit --worktree to run in the directory.'
    )

    const emptyRepo = makeTempDir('studio-wt-empty-')
    git(emptyRepo, 'init', '-b', 'main')
    expect(() => createManagedWorktree(emptyRepo, task, 'Worker', 'n-1234abcd')).toThrow(
      'Cannot create worktree: git repository has no commits yet. Commit first or omit --worktree.'
    )

    const repo = initRepo()
    expect(() => createManagedWorktree(repo, task, 'Worker', 'n-1234abcd', 'no-such-ref')).toThrow(
      'Base ref not found: no-such-ref'
    )
    expect(() =>
      createManagedWorktree(repo, task, 'Worker', 'n-1234abcd', '--upload-pack=x')
    ).toThrow('Base ref not found: --upload-pack=x')
    expect(existsSync(join(repo, '.agent-studio'))).toBe(false)
  })

  it('creates worktrees in task storage and uses the parent repository and HEAD', async () => {
    const repo = initRepo()
    const { service, project, started } = createHarness(repo)
    const { task } = await service.createTask({
      project_id: project.id,
      name: 'Parallel Feature!',
      preset_id: 'claude',
    })
    const headSha = git(repo, 'rev-parse', 'HEAD')
    writeFileSync(join(repo, 'README.md'), '# uncommitted main edit\n', 'utf8')

    const first = await service.recruit({
      task_id: task.id,
      name: 'Lead One',
      worktree: true,
    })
    expect(first.worktree_managed).toBe(true)
    expectRepoRoot(first.worktree_repo_root, repo)
    expect(existsSync(join(repo, '.agent-studio'))).toBe(false)
    const expectedRoot = join(resolveTaskStorageDir(task), 'worktrees')
    const firstShort = first.id.replace(/^n-/, '')
    expect(first.cwd).toBe(join(expectedRoot, `lead-one-${firstShort}`))
    expect(first.worktree_branch).toBe(`studio/parallel-feature/lead-one-${firstShort}`)
    expect(first.worktree_base).toBe('main')
    expect(git(first.cwd, 'rev-parse', 'HEAD')).toBe(headSha)
    expect(started).toContain(first.id)

    writeFileSync(join(first.cwd, 'lead.ts'), 'export const x = 1\n', 'utf8')
    git(first.cwd, 'add', 'lead.ts')
    git(first.cwd, 'commit', '-m', 'lead work')

    const child = await service.recruit({
      task_id: task.id,
      parent_id: first.id,
      name: 'Child Worker',
      worktree: true,
    })
    const childShort = child.id.replace(/^n-/, '')
    expect(child.cwd).toBe(join(expectedRoot, `child-worker-${childShort}`))
    expect(child.cwd.startsWith(first.cwd)).toBe(false)
    expectRepoRoot(child.worktree_repo_root, repo)
    expect(child.worktree_base).toBe(first.worktree_branch)
    expect(git(child.cwd, 'rev-parse', 'HEAD')).toBe(git(first.cwd, 'rev-parse', 'HEAD'))

    expect(git(first.cwd, 'status', '--porcelain')).toBe('')
    expect(git(repo, 'status', '--porcelain')).toBe('M README.md')
    git(repo, 'checkout', '--', 'README.md')
    expect(git(repo, 'status', '--porcelain')).toBe('')
    expect(git(repo, 'branch', '--show-current')).toBe('main')
    expect(service.getProjectGitInfo(project.id).current_branch).toBe('main')
  })

  it('honors explicit base refs, detached HEAD, and linked-worktree project roots', async () => {
    const repo = initRepo()
    const { service, project } = createHarness(repo)
    const { task } = await service.createTask({
      project_id: project.id,
      name: 'bases',
      preset_id: 'claude',
    })

    git(repo, 'checkout', '-b', 'feat/base')
    writeFileSync(join(repo, 'base.txt'), 'from feat/base\n', 'utf8')
    git(repo, 'add', 'base.txt')
    git(repo, 'commit', '-m', 'base commit')
    const baseSha = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', 'main')

    const fromBase = await service.recruit({
      task_id: task.id,
      name: 'Based Worker',
      worktree: true,
      worktree_base: 'feat/base',
    })
    expect(fromBase.worktree_base).toBe('feat/base')
    expect(git(fromBase.cwd, 'rev-parse', 'HEAD')).toBe(baseSha)
    expect(git(repo, 'branch', '--show-current')).toBe('main')

    git(repo, 'checkout', '--detach', 'HEAD')
    const detached = await service.recruit({
      task_id: task.id,
      name: 'Detached Worker',
      worktree: true,
    })
    expect(detached.worktree_base).toBe(git(repo, 'rev-parse', 'HEAD'))
    git(repo, 'checkout', 'main')

    const linkedDir = join(makeTempDir('studio-wt-linked-'), 'linked')
    git(repo, 'worktree', 'add', '-b', 'linked-root', linkedDir, 'main')
    const linkedRoot = realpathSync(linkedDir)
    const target = createManagedWorktree(
      linkedRoot,
      { id: task.id, name: task.name },
      'Linked Child',
      'n-cafef00d'
    )
    expect(target.cwd).toBe(join(resolveTaskStorageDir(task), 'worktrees', 'linked-child-cafef00d'))
    expect(branchExists(repo, target.branch)).toBe(true)
  })

  it('slugifies names, falls back for non-ASCII names, and appends suffixes on conflicts', () => {
    const repo = initRepo()
    const task = { id: 't-slug', name: '中文任务' }

    const chinese = createManagedWorktree(repo, task, '后端开发', 'n-ab12cd34')
    expect(chinese.cwd).toBe(join(resolveTaskStorageDir(task), 'worktrees', 'node-ab12cd34'))
    expect(chinese.branch).toBe('studio/task/node-ab12cd34')

    const symbols = createManagedWorktree(repo, task, '  Feat/Auth: V2!  ', 'n-0000ffff')
    expect(symbols.branch).toBe('studio/task/feat-auth-v2-0000ffff')

    const conflictTask = { id: 't-conflict', name: 'Conflict Task' }
    const existingBranch = 'studio/conflict-task/worker-1111aaaa'
    git(repo, 'branch', existingBranch, 'HEAD')
    const conflictDir = join(resolveTaskStorageDir(conflictTask), 'worktrees', 'worker-1111aaaa-2')
    mkdirSync(conflictDir, { recursive: true })

    const allocated = createManagedWorktree(repo, conflictTask, 'Worker', 'n-1111aaaa')
    expect(allocated.branch).toBe(`${existingBranch}-3`)
    expect(allocated.cwd).toBe(
      join(resolveTaskStorageDir(conflictTask), 'worktrees', 'worker-1111aaaa-3')
    )
    expect(git(repo, 'rev-parse', existingBranch)).toBe(git(repo, 'rev-parse', 'main'))
  })

  it('validates recruit argument combinations without creating nodes or worktrees', async () => {
    const repo = initRepo()
    const { db, service, project, started } = createHarness(repo)
    const { task } = await service.createTask({
      project_id: project.id,
      name: 'validation',
      preset_id: 'claude',
    })

    await expect(
      service.recruit({ task_id: task.id, name: 'Bad Base', worktree_base: 'main' })
    ).rejects.toThrow('worktree_base requires worktree')
    await expect(
      service.recruit({ task_id: task.id, name: 'Bad Cwd', worktree: true, cwd: repo })
    ).rejects.toThrow('worktree cannot be combined with cwd')
    await expect(
      service.recruit({
        task_id: task.id,
        name: 'Missing Base',
        worktree: true,
        worktree_base: 'missing-branch',
      })
    ).rejects.toThrow('Base ref not found: missing-branch')

    const before = git(repo, 'worktree', 'list', '--porcelain')
    await expect(
      service.recruit({
        task_id: task.id,
        name: 'Bad Swarm',
        worktree: true,
        swarm: true,
        start: false,
      })
    ).rejects.toMatchObject({ code: 'native_launch.unsupported' })
    expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(before)
    expect(db.listNodes(task.id)).toHaveLength(1)
    expect(started).toEqual([task.root_node_id])
  })

  it('creates worktrees from the actual selected repository and cleans them after moving out of a project', async () => {
    const repoA = initRepo()
    const repoB = initRepo()
    const { db, service, project } = createHarness(repoA)
    service.updateProject({ id: project.id, directories: [repoA, repoB] })
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'multi-repo',
      preset_id: 'claude',
      cwd: repoB,
    })
    mkdirSync(join(repoB, 'sub'))
    const relativeChild = await service.recruit(
      { task_id: task.id, name: 'relative', cwd: 'sub', start: false },
      root.id
    )
    expect(relativeChild.cwd).toBe(join(repoB, 'sub'))
    const fromParent = await service.recruit(
      { task_id: task.id, name: 'parent', worktree: true, start: false },
      root.id
    )
    const explicit = await service.recruit(
      {
        task_id: task.id,
        name: 'explicit',
        worktree: true,
        worktree_repo_root: repoA,
        start: false,
      },
      root.id
    )
    expectRepoRoot(fromParent.worktree_repo_root, repoB)
    expectRepoRoot(explicit.worktree_repo_root, repoA)
    expect(branchExists(repoB, fromParent.worktree_branch!)).toBe(true)
    expect(branchExists(repoA, explicit.worktree_branch!)).toBe(true)
    expect(branchExists(repoA, fromParent.worktree_branch!)).toBe(false)
    expect(fromParent.cwd.startsWith(join(resolveTaskStorageDir(task), 'worktrees'))).toBe(true)
    expect(existsSync(join(repoA, '.agent-studio'))).toBe(false)
    expect(existsSync(join(repoB, '.agent-studio'))).toBe(false)

    const metadata = service.createProject({ name: 'No directories' })
    service.moveTask({ id: task.id, project_id: metadata.id })
    await service.deleteProject(metadata.id)
    expect(db.getTask(task.id)).toMatchObject({ project_id: null, storage_dir: task.storage_dir })
    await service.deleteTask(task.id, { cleanupWorktrees: true })
    expect(existsSync(fromParent.cwd)).toBe(false)
    expect(existsSync(explicit.cwd)).toBe(false)
    expect(branchExists(repoB, fromParent.worktree_branch!)).toBe(false)
    expect(branchExists(repoA, explicit.worktree_branch!)).toBe(false)
    expect(existsSync(join(repoB, 'sub'))).toBe(true)
    expect(existsSync(join(repoA, 'README.md'))).toBe(true)
    expect(existsSync(join(repoB, 'README.md'))).toBe(true)
  })
})

describe('inspectNodeWorktree risk detection', () => {
  it('reports clean, uncommitted, untracked, unmerged, unpushed, and failed checks', async () => {
    const repo = initRepo()
    const { service, project } = createHarness(repo)
    const { task } = await service.createTask({
      project_id: project.id,
      name: 'risks',
      preset_id: 'claude',
    })
    const worker = await service.recruit({ task_id: task.id, name: 'Risky', worktree: true })

    const initial = service.inspectWorktrees(task.id)
    expect(initial.worktrees).toHaveLength(1)
    expect(initial.worktrees[0]?.is_clean).toBe(true)
    expect(initial.worktrees[0]?.risks).toEqual([])

    writeFileSync(join(worker.cwd, 'README.md'), '# modified\n', 'utf8')
    expect(inspectNodeWorktree(worker).risks.map((r) => r.code)).toEqual(['uncommitted'])
    git(worker.cwd, 'checkout', '--', 'README.md')

    writeFileSync(join(worker.cwd, 'scratch.txt'), 'untracked\n', 'utf8')
    expect(inspectNodeWorktree(worker).risks.map((r) => r.code)).toEqual(['untracked'])
    rmSync(join(worker.cwd, 'scratch.txt'))

    const remoteDir = makeTempDir('studio-wt-remote-')
    git(remoteDir, 'init', '--bare')
    git(repo, 'remote', 'add', 'origin', remoteDir)
    git(repo, 'push', 'origin', 'main')
    git(worker.cwd, 'push', '-u', 'origin', worker.worktree_branch as string)

    writeFileSync(join(worker.cwd, 'feature.ts'), 'export const a = 1\n', 'utf8')
    git(worker.cwd, 'add', 'feature.ts')
    git(worker.cwd, 'commit', '-m', 'local feature')
    expect(inspectNodeWorktree(worker).risks.map((r) => r.code)).toEqual(['unmerged', 'unpushed'])

    const noUpstream = { ...worker, worktree_branch: 'studio/risks/local-only' }
    expect(inspectNodeWorktree(noUpstream).risks.map((r) => r.code)).toEqual([
      'unmerged',
      'unpushed',
    ])

    const missingBase = { ...worker, worktree_base: 'deleted-ref' }
    const failed = inspectNodeWorktree(missingBase)
    expect(failed.is_clean).toBe(false)
    expect(failed.risks.map((r) => r.code)).toContain('check_failed')

    rmSync(worker.cwd, { recursive: true, force: true })
    const removed = inspectNodeWorktree(worker)
    expect(removed.exists_on_disk).toBe(false)
    expect(removed.is_clean).toBe(true)
  })
})

describe('managed worktree cleanup on node/task deletion', () => {
  it('preserves worktrees by default and cleans only managed worktrees when requested', async () => {
    const repo = initRepo()
    const externalDir = makeTempDir('studio-wt-external-')
    const { db, service, project, stopped } = createHarness(repo)
    const { task } = await service.createTask({
      project_id: project.id,
      name: 'cleanup',
      preset_id: 'claude',
    })

    const keep = await service.recruit({ task_id: task.id, name: 'Keep', worktree: true })
    const drop = await service.recruit({ task_id: task.id, name: 'Drop', worktree: true })
    const nested = await service.recruit({
      task_id: task.id,
      parent_id: drop.id,
      name: 'Nested',
      worktree: true,
    })
    const external = await service.recruit({
      task_id: task.id,
      name: 'External',
      cwd: externalDir,
    })
    expect(external.cwd).toBe(externalDir)
    expect(external.worktree_managed).toBeFalsy()

    await service.deleteNode(task.id, keep.id)
    expect(existsSync(keep.cwd)).toBe(true)
    expect(branchExists(repo, keep.worktree_branch as string)).toBe(true)

    writeFileSync(join(drop.cwd, 'dirty.txt'), 'unsaved\n', 'utf8')
    const result = await service.deleteNode(task.id, drop.id, {
      recursive: true,
      cleanupWorktrees: true,
    })
    expect(result.deleted_ids).toEqual([nested.id, drop.id])
    expect(stopped).toEqual(expect.arrayContaining([keep.id, nested.id, drop.id]))
    expect(existsSync(drop.cwd)).toBe(false)
    expect(existsSync(nested.cwd)).toBe(false)
    expect(branchExists(repo, drop.worktree_branch as string)).toBe(false)
    expect(branchExists(repo, nested.worktree_branch as string)).toBe(false)

    await service.deleteTask(task.id, { cleanupWorktrees: true })
    expect(existsSync(externalDir)).toBe(true)
    expect(existsSync(repo)).toBe(true)
    expect(db.getTask(task.id)).toBeUndefined()
  })

  it('finishes cleanup when directories were manually removed or one branch cannot be deleted', () => {
    const repo = initRepo()
    const first = createManagedWorktree(
      repo,
      { id: 't-manual', name: 'Manual' },
      'Gone',
      'n-aaaa0001'
    )
    const second = createManagedWorktree(
      repo,
      { id: 't-manual', name: 'Manual' },
      'Locked',
      'n-aaaa0002'
    )
    const third = createManagedWorktree(
      repo,
      { id: 't-manual', name: 'Manual' },
      'Healthy',
      'n-aaaa0003'
    )
    rmSync(first.cwd, { recursive: true, force: true })

    // Move the second worktree so its recorded branch is checked out elsewhere and cannot be -D'd.
    const movedDir = join(makeTempDir('studio-wt-moved-'), 'moved')
    git(repo, 'worktree', 'move', second.cwd, movedDir)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const asNode = (
      target: ReturnType<typeof createManagedWorktree>,
      id: string,
      managed = true
    ): Pick<
      AgentNode,
      'id' | 'name' | 'cwd' | 'worktree_managed' | 'worktree_branch' | 'worktree_repo_root'
    > => ({
      id,
      name: id,
      cwd: target.cwd,
      worktree_managed: managed,
      worktree_branch: target.branch,
      worktree_repo_root: target.repoRoot,
    })
    const unmanaged: AgentNode = {
      ...asNode(first, 'n-unmanaged', false),
      task_id: 't-manual',
      parent_id: null,
      role: 'worker',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: null,
      status: 'stopped',
      session_id: null,
      sort_order: 0,
      unread_count: 0,
      last_active_at: null,
      exit_code: null,
      created_at: 0,
      updated_at: 0,
    }

    expect(() =>
      cleanupManagedWorktrees([
        asNode(first, 'n-aaaa0001'),
        asNode(second, 'n-aaaa0002'),
        { ...asNode(third, 'n-aaaa0003'), worktree_repo_root: null },
        unmanaged,
      ])
    ).not.toThrow()

    expect(branchExists(repo, first.branch)).toBe(false)
    expect(branchExists(repo, second.branch)).toBe(true)
    expect(existsSync(third.cwd)).toBe(false)
    expect(branchExists(repo, third.branch)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('passes worktree and cleanup_worktrees through the control RPC routes', async () => {
    const repo = initRepo()
    const { db, service, project } = createHarness(repo)
    const { task } = await service.createTask({
      project_id: project.id,
      name: 'rpc',
      preset_id: 'claude',
    })
    const ctx = { isMaster: true, node: null }
    const deps = { service, broadcast: () => {} }

    const worker = (await dispatchRpc(
      'node.recruit',
      { task_id: task.id, name: 'Rpc Worker', worktree: true, start: false },
      ctx,
      deps
    )) as AgentNode
    expect(worker.worktree_managed).toBe(true)
    expect(existsSync(worker.cwd)).toBe(true)

    await dispatchRpc('node.delete', { task_id: task.id, target: worker.id }, ctx, deps)
    expect(existsSync(worker.cwd)).toBe(true)

    const second = (await dispatchRpc(
      'node.recruit',
      { task_id: task.id, name: 'Rpc Cleanup', worktree: true, start: false },
      ctx,
      deps
    )) as AgentNode
    await dispatchRpc('task.delete', { id: task.id, cleanup_worktrees: true }, ctx, deps)
    expect(existsSync(worker.cwd)).toBe(true)
    expect(existsSync(second.cwd)).toBe(false)
    expect(branchExists(repo, second.worktree_branch as string)).toBe(false)
    expect(db.getTask(task.id)).toBeUndefined()
  })
})

describe('legacy database migration', () => {
  it('adds missing worktree columns on open without losing existing rows', async () => {
    const repo = initRepo()
    const dbDir = makeTempDir('studio-wt-legacy-')
    const dbPath = join(dbDir, 'studio.db')

    {
      const { service, project } = createHarness(repo, dbPath)
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'legacy',
        preset_id: 'claude',
      })
      for (const db of dbs.splice(0)) db.close()

      const raw = new DatabaseSync(dbPath)
      raw.exec(`
        ALTER TABLE nodes DROP COLUMN worktree_managed;
        ALTER TABLE nodes DROP COLUMN worktree_branch;
        ALTER TABLE nodes DROP COLUMN worktree_base;
      `)
      const cols = (raw.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
      expect(cols).not.toContain('worktree_managed')
      raw.close()

      const reopened = new StudioDb(dbPath)
      dbs.push(reopened)
      const migratedCols = (
        reopened.db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>
      ).map((c) => c.name)
      expect(migratedCols).toEqual(
        expect.arrayContaining(['worktree_managed', 'worktree_branch', 'worktree_base'])
      )
      const rootAfter = reopened.getNode(root.id)
      expect(rootAfter?.name).toBe(root.name)
      expect(rootAfter?.worktree_managed).toBeNull()
      expect(rootAfter?.worktree_branch).toBeNull()
      expect(rootAfter?.worktree_base).toBeNull()

      const pty = new PtyManager(
        reopened,
        { onTerminal: () => {}, onNodesChanged: () => {} },
        () => ({})
      )
      pty.start = async () => {}
      const svc = new StudioService(reopened, pty, {
        projects: () => {},
        tasks: () => {},
        nodes: () => {},
        presets: () => {},
      })
      const fresh = await svc.recruit({ task_id: task.id, name: 'New Worker', worktree: true })
      expect(fresh.worktree_managed).toBe(true)
      expect(existsSync(fresh.cwd)).toBe(true)
    }
  })
})
