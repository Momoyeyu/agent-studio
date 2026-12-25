import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  listFilesInDirectory,
  MAX_NODE_DIR_BYTES,
  MAX_NODE_DIRS,
  resetNodeFileListCache,
} from '../../src/kernel/node-files.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { NodeFileListResult } from '../../src/shared/file-list-types.ts'

const MASTER: CallerContext = { isMaster: true, node: null }
const openDbs: StudioDb[] = []
const tempDirs: string[] = []

afterEach(() => {
  vi.useRealTimers()
  resetNodeFileListCache()
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const writeFile = (root: string, relPath: string, body = 'x\n'): void => {
  const abs = join(root, ...relPath.split('/'))
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, body)
}

const git = (cwd: string, ...args: string[]): void => {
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
    { cwd, encoding: 'utf8', stdio: 'pipe' }
  )
}

const initRepo = (): string => {
  const dir = makeTempDir('studio-listdirs-git-')
  git(dir, 'init', '-b', 'main')
  return dir
}

const createRpcHarness = async (cwd: string) => {
  const projectDir = makeTempDir('studio-listdirs-proj-')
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
  const project = service.createProject({ name: 'dirs', root_dir: projectDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'dirs',
    preset_id: 'claude',
  })
  db.db.prepare('UPDATE nodes SET cwd = ? WHERE id = ?').run(cwd, root.id)
  const rpc = (method: string, body: Record<string, unknown> = {}) =>
    dispatchRpc(method, body, MASTER, { service, broadcast: () => {} })
  return { rpc, root }
}

describe('listFilesInDirectory dirs (git)', () => {
  it('derives sorted ancestor dirs, honors .gitignore, keeps tracked dot-dirs, and omits .git', async () => {
    const repo = initRepo()
    writeFile(repo, '.gitignore', 'ignored/\n')
    writeFile(repo, 'a/b/c.ts')
    writeFile(repo, 'a/d.ts')
    writeFile(repo, '.github/workflows/ci.yml')
    writeFile(repo, 'ignored/secret.txt')
    mkdirSync(join(repo, 'empty-untracked'))
    git(repo, 'add', '.gitignore', 'a', '.github')

    const result = await listFilesInDirectory(repo)
    expect(result.source).toBe('git')
    expect(result.dirs).toEqual(['.github', '.github/workflows', 'a', 'a/b'])
    expect(result.dirs).not.toContain('')
    expect(result.dirs).not.toContain('.')
    expect(result.dirs.some((d) => d.endsWith('/'))).toBe(false)
    expect(result.truncated).toBe(false)
  })

  it('returns dirs relative to a subdirectory cwd', async () => {
    const repo = initRepo()
    writeFile(repo, 'pkg/one.ts')
    writeFile(repo, 'pkg/nested/deep/two.ts')
    git(repo, 'add', '.')

    const result = await listFilesInDirectory(join(repo, 'pkg'))
    expect(result.files).toEqual(['nested/deep/two.ts', 'one.ts'])
    expect(result.dirs).toEqual(['nested', 'nested/deep'])
  })

  it('derives dirs from the full file set even when files are capped', async () => {
    const repo = initRepo()
    writeFile(repo, 'alpha/a.ts')
    writeFile(repo, 'beta/b.ts')
    writeFile(repo, 'gamma/c.ts')
    git(repo, 'add', '.')

    const result = await listFilesInDirectory(repo, { maxFiles: 1 })
    expect(result.files).toEqual(['alpha/a.ts'])
    expect(result.dirs).toEqual(['alpha', 'beta', 'gamma'])
    expect(result.truncated).toBe(true)
  })

  it('caps dirs by count and bytes without affecting files', async () => {
    const repo = initRepo()
    writeFile(repo, 'root.txt')
    writeFile(repo, 'd1/a.ts')
    writeFile(repo, 'd2/b.ts')
    writeFile(repo, 'd3/c.ts')
    git(repo, 'add', '.')

    const byCount = await listFilesInDirectory(repo, { maxDirs: 2 })
    expect(byCount.dirs).toEqual(['d1', 'd2'])
    expect(byCount.files).toEqual(['d1/a.ts', 'd2/b.ts', 'd3/c.ts', 'root.txt'])
    expect(byCount.truncated).toBe(true)

    const exact = await listFilesInDirectory(repo, { maxDirs: 3 })
    expect(exact.dirs).toEqual(['d1', 'd2', 'd3'])
    expect(exact.truncated).toBe(false)

    const byBytes = await listFilesInDirectory(repo, { maxDirBytes: 6 })
    expect(byBytes.dirs).toEqual(['d1', 'd2'])
    expect(byBytes.files).toHaveLength(4)
    expect(byBytes.truncated).toBe(true)

    expect(MAX_NODE_DIRS).toBe(5000)
    expect(MAX_NODE_DIR_BYTES).toBe(256 * 1024)
  })

  it('returns dirs from the node.listFiles RPC and refreshes them on force', async () => {
    const repo = initRepo()
    writeFile(repo, 'src/index.ts')
    git(repo, 'add', '.')
    const { rpc, root } = await createRpcHarness(repo)

    const first = (await rpc('node.listFiles', { node_id: root.id })) as NodeFileListResult
    expect(first).toEqual({
      files: ['src/index.ts'],
      dirs: ['src'],
      truncated: false,
      source: 'git',
    })

    writeFile(repo, 'docs/guide.md')
    const cached = (await rpc('node.listFiles', { node_id: root.id })) as NodeFileListResult
    expect(cached.dirs).toEqual(['src'])

    const forced = (await rpc('node.listFiles', {
      node_id: root.id,
      force: true,
    })) as NodeFileListResult
    expect(forced.dirs).toEqual(['docs', 'src'])
  })
})

describe('listFilesInDirectory dirs (walk fallback)', () => {
  it('records visited dirs while skipping dot-dirs, heavy dirs, and symlinked dirs', async () => {
    const dir = makeTempDir('studio-listdirs-walk-')
    const outside = makeTempDir('studio-listdirs-outside-')
    writeFile(outside, 'nested/secret.txt')
    writeFile(dir, 'top.txt')
    writeFile(dir, 'src/deep/a.ts')
    mkdirSync(join(dir, 'empty-dir'))
    writeFile(dir, 'node_modules/pkg/i.js')
    writeFile(dir, 'dist/b.js')
    writeFile(dir, '.hidden/h.txt')
    writeFile(dir, '.git/config')
    symlinkSync(outside, join(dir, 'linked-dir'))

    const result = await listFilesInDirectory(dir)
    expect(result.source).toBe('walk')
    expect(result.dirs).toEqual(['empty-dir', 'src', 'src/deep'])
    expect(result.files).toEqual(['src/deep/a.ts', 'top.txt'])
    expect(result.truncated).toBe(false)
  })

  it('caps dirs independently of files on the walk path', async () => {
    const dir = makeTempDir('studio-listdirs-walk-cap-')
    writeFile(dir, 'd1/a.txt')
    writeFile(dir, 'd2/b.txt')
    writeFile(dir, 'd3/c.txt')

    const byCount = await listFilesInDirectory(dir, { maxDirs: 1 })
    expect(byCount.dirs).toHaveLength(1)
    expect(byCount.files).toEqual(['d1/a.txt', 'd2/b.txt', 'd3/c.txt'])
    expect(byCount.truncated).toBe(true)

    const byBytes = await listFilesInDirectory(dir, { maxDirBytes: 3 })
    expect(byBytes.dirs).toHaveLength(1)
    expect(byBytes.files).toEqual(['d1/a.txt', 'd2/b.txt', 'd3/c.txt'])
    expect(byBytes.truncated).toBe(true)
  })

  it('keeps walking for dirs after the file cap is hit', async () => {
    const dir = makeTempDir('studio-listdirs-walk-files-first-')
    writeFile(dir, 'a.txt')
    writeFile(dir, 'b.txt')
    writeFile(dir, 'sub/c.txt')

    const result = await listFilesInDirectory(dir, { maxFiles: 1 })
    expect(result.files).toHaveLength(1)
    expect(result.dirs).toEqual(['sub'])
    expect(result.truncated).toBe(true)
  })

  it('caches dirs within the TTL and refreshes on force', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'))
    const dir = makeTempDir('studio-listdirs-cache-')
    writeFile(dir, 'one/a.txt')

    expect((await listFilesInDirectory(dir)).dirs).toEqual(['one'])
    writeFile(dir, 'two/b.txt')

    expect((await listFilesInDirectory(dir)).dirs).toEqual(['one'])
    expect((await listFilesInDirectory(dir, { force: true })).dirs).toEqual(['one', 'two'])
  })
})
