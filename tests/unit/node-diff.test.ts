import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { NodeDiffService } from '../../src/kernel/node-diff.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const openDbs: StudioDb[] = []
const tempDirs: string[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' }
  )

const createHarness = async (cwd: string, worktreeBase: string | null = null) => {
  const projectDir = mkdtempSync(join(tmpdir(), 'studio-diff-proj-'))
  tempDirs.push(projectDir)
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
  const project = service.createProject({ name: 'diff', root_dir: projectDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'diff',
    preset_id: 'claude',
  })
  db.db
    .prepare('UPDATE nodes SET cwd = ?, worktree_base = ? WHERE id = ?')
    .run(cwd, worktreeBase, root.id)
  return { root, diffs: new NodeDiffService(service) }
}

const initRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-diff-repo-'))
  tempDirs.push(dir)
  git(dir, 'init', '-b', 'main')
  writeFileSync(join(dir, 'tracked.txt'), 'line1\nline2\nline3\n')
  writeFileSync(join(dir, 'stable.txt'), 'stable\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'initial')
  return dir
}

describe('NodeDiffService', () => {
  it('returns honest non-git summaries and caches them', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'studio-nongit-'))
    tempDirs.push(plain)
    const { root, diffs } = await createHarness(plain)
    const summary = await diffs.summary(root.id)
    expect(summary).toMatchObject({
      node_id: root.id,
      is_git_repo: false,
      can_compare_base: false,
      files: [],
      total_added: 0,
      total_deleted: 0,
      pr_url: null,
    })
  })

  it('summarizes staged, unstaged, untracked, binary and oversized files in workspace mode', async () => {
    const repo = initRepo()
    writeFileSync(join(repo, 'tracked.txt'), 'line1\nchanged\nline3\n')
    writeFileSync(join(repo, 'staged.txt'), 'staged content\n')
    git(repo, 'add', 'staged.txt')
    writeFileSync(join(repo, 'new-note.txt'), 'alpha\nbeta\n')
    writeFileSync(join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 3]))
    writeFileSync(join(repo, 'huge.txt'), `${'x'.repeat(1024)}\n`.repeat(600))

    const { root, diffs } = await createHarness(repo)
    const summary = await diffs.summary(root.id, 'workspace', true)
    expect(summary.is_git_repo).toBe(true)
    expect(summary.branch).toBe('main')
    const byPath = new Map(summary.files.map((f) => [f.path, f]))

    expect(byPath.get('tracked.txt')).toMatchObject({ status: 'modified', added: 1, deleted: 1 })
    expect(byPath.get('staged.txt')).toMatchObject({ status: 'added', added: 1 })
    expect(byPath.get('new-note.txt')).toMatchObject({
      status: 'untracked',
      untracked: true,
      added: 2,
    })
    expect(byPath.get('blob.bin')).toMatchObject({ status: 'untracked', binary: true, added: 0 })
    expect(byPath.get('huge.txt')).toMatchObject({ status: 'untracked', too_large: true })

    const trackedPatch = await diffs.filePatch(root.id, 'tracked.txt')
    expect(trackedPatch.patch).toContain('-line2')
    expect(trackedPatch.patch).toContain('+changed')
    expect(trackedPatch).toMatchObject({ added: 1, deleted: 1, binary: false, too_large: false })

    const untrackedPatch = await diffs.filePatch(root.id, 'new-note.txt')
    expect(untrackedPatch).toMatchObject({ status: 'untracked', added: 2, binary: false })
    expect(untrackedPatch.patch).toContain('--- /dev/null')
    expect(untrackedPatch.patch).toContain('+++ b/new-note.txt')
    expect(untrackedPatch.patch).toContain('+alpha')

    const binPatch = await diffs.filePatch(root.id, 'blob.bin')
    expect(binPatch).toMatchObject({ binary: true, patch: '' })

    const hugePatch = await diffs.filePatch(root.id, 'huge.txt')
    expect(hugePatch).toMatchObject({ too_large: true, patch: '' })
  })

  it('compares against merge-base in base mode, including committed branch changes', async () => {
    const repo = initRepo()
    git(repo, 'checkout', '-b', 'feature')
    writeFileSync(join(repo, 'committed.txt'), 'committed on branch\n')
    git(repo, 'add', 'committed.txt')
    git(repo, 'commit', '-m', 'branch change')
    writeFileSync(join(repo, 'stable.txt'), 'stable\nuncommitted on branch\n')

    const { root, diffs } = await createHarness(repo, 'main')
    const workspace = await diffs.summary(root.id, 'workspace', true)
    expect(workspace.files.map((f) => f.path)).toEqual(['stable.txt'])

    const base = await diffs.summary(root.id, 'base', true)
    expect(base.can_compare_base).toBe(true)
    expect(base.base_ref).toBe('main')
    expect(base.files.map((f) => f.path)).toEqual(['committed.txt', 'stable.txt'])

    const patch = await diffs.filePatch(root.id, 'committed.txt', 'base')
    expect(patch.patch).toContain('+committed on branch')
    expect(patch.status).toBe('added')
  })

  it('rejects path traversal and refuses to follow symlinks outside the repository', async () => {
    const repo = initRepo()
    const { root, diffs } = await createHarness(repo)
    await expect(diffs.filePatch(root.id, '../secret.txt')).rejects.toThrow(/Invalid path/)
    await expect(diffs.filePatch(root.id, '/etc/passwd')).rejects.toThrow(/Invalid path/)

    const outsideDir = mkdtempSync(join(tmpdir(), 'studio-outside-'))
    tempDirs.push(outsideDir)
    const outside = join(outsideDir, 'secret.txt')
    writeFileSync(outside, 'top secret\n')
    symlinkSync(outside, join(repo, 'escape.txt'))

    await expect(diffs.filePatch(root.id, 'escape.txt')).rejects.toThrow(/Invalid path/)
    const summary = await diffs.summary(root.id, 'workspace', true)
    expect(summary.files.find((f) => f.path === 'escape.txt')?.binary).toBe(true)
  })

  it('lists individual untracked files inside brand-new directories instead of collapsing directories', async () => {
    const repo = initRepo()
    const nested = join(repo, 'src', 'components', 'chat')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'ChatView.tsx'), 'export const ChatView = () => null\n')

    const { root, diffs } = await createHarness(repo)
    const summary = await diffs.summary(root.id, 'workspace', true)
    const paths = summary.files.map((f) => f.path)
    expect(paths).toEqual(['src/components/chat/ChatView.tsx'])
    expect(summary.files[0]).toMatchObject({
      status: 'untracked',
      binary: false,
      added: 1,
    })

    const patch = await diffs.filePatch(root.id, 'src/components/chat/ChatView.tsx')
    expect(patch.binary).toBe(false)
    expect(patch.patch).toContain('+export const ChatView = () => null')
  })

  it.skipIf(process.platform === 'win32')(
    'treats colon-prefixed filenames as literal paths rather than git pathspec magic',
    async () => {
      const repo = initRepo()
      writeFileSync(join(repo, ':odd.txt'), 'initial\n')
      git(repo, '--literal-pathspecs', 'add', '--', ':odd.txt')
      git(repo, 'commit', '-m', 'add colon file')
      writeFileSync(join(repo, ':odd.txt'), 'initial\nchanged\n')
      writeFileSync(join(repo, 'tracked.txt'), 'line1\nline2\nline3\nextra\n')

      const { root, diffs } = await createHarness(repo)
      const patch = await diffs.filePatch(root.id, ':odd.txt')
      expect(patch.patch).toContain('+changed')
      expect(patch.patch).not.toContain('+extra')
    }
  )
})
