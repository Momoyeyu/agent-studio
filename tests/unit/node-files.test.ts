import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  listFilesInDirectory,
  MAX_NODE_FILES,
  MAX_NODE_PATH_BYTES,
  resetNodeFileListCache,
} from '../../src/kernel/node-files.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { NodeFileListResult } from '../../src/shared/file-list-types.ts'

const MASTER: CallerContext = { isMaster: true, node: null }
const AGENT: CallerContext = { isMaster: false, node: null }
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
  const dir = makeTempDir('studio-listfiles-git-')
  git(dir, 'init', '-b', 'main')
  return dir
}

const createRpcHarness = async (cwd: string) => {
  const projectDir = makeTempDir('studio-listfiles-proj-')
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
  const project = service.createProject({ name: 'files', root_dir: projectDir })
  const { root } = await service.createTask({
    project_id: project.id,
    name: 'files',
    preset_id: 'claude',
  })
  db.db.prepare('UPDATE nodes SET cwd = ? WHERE id = ?').run(cwd, root.id)
  const rpc = (method: string, body: Record<string, unknown> = {}, ctx: CallerContext = MASTER) =>
    dispatchRpc(method, body, ctx, { service, broadcast: () => {} })
  return { rpc, root, db }
}

describe('listFilesInDirectory', () => {
  it('lists tracked and untracked git files, honors .gitignore, and excludes .git internals', async () => {
    const repo = initRepo()
    writeFile(repo, '.gitignore', 'ignored/\n*.log\n')
    writeFile(repo, 'tracked.txt')
    writeFile(repo, 'src/deep/nested.ts')
    writeFile(repo, 'ignored/secret.txt')
    writeFile(repo, 'debug.log')
    git(repo, 'add', '.gitignore', 'tracked.txt', 'src')
    git(repo, 'commit', '-m', 'initial')
    writeFile(repo, 'untracked.md')
    writeFile(repo, 'src/untracked.ts')

    const result = await listFilesInDirectory(repo)
    expect(result).toEqual({
      files: [
        '.gitignore',
        'src/deep/nested.ts',
        'src/untracked.ts',
        'tracked.txt',
        'untracked.md',
      ],
      dirs: ['src', 'src/deep'],
      truncated: false,
      source: 'git',
    })
  })

  it('returns cwd-relative POSIX paths without duplicates or directory entries from a subdirectory', async () => {
    const repo = initRepo()
    writeFile(repo, 'top.txt')
    writeFile(repo, 'sub/a.txt')
    writeFile(repo, 'sub/deep/b.txt')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'initial')
    const nested = join(repo, 'vendor-repo')
    mkdirSync(nested)
    git(nested, 'init', '-b', 'main')
    writeFile(repo, 'vendor-repo/inner.txt')

    const rootResult = await listFilesInDirectory(repo)
    expect(rootResult.source).toBe('git')
    expect(rootResult.files).toEqual(['sub/a.txt', 'sub/deep/b.txt', 'top.txt'])
    expect(rootResult.dirs).toEqual(['sub', 'sub/deep'])
    expect(rootResult.files.some((f) => f.endsWith('/'))).toBe(false)
    expect(new Set(rootResult.files).size).toBe(rootResult.files.length)

    const subResult = await listFilesInDirectory(join(repo, 'sub'))
    expect(subResult).toEqual({
      files: ['a.txt', 'deep/b.txt'],
      dirs: ['deep'],
      truncated: false,
      source: 'git',
    })
  })

  it('preserves spaces and unicode in git paths', async () => {
    const repo = initRepo()
    writeFile(repo, 'with space.txt')
    writeFile(repo, 'café/naïve.txt')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'initial')

    const result = await listFilesInDirectory(repo)
    expect(result.files).toContain('with space.txt')
    expect(result.files).toContain('café/naïve.txt')
  })

  it('falls back to a bounded walk outside git, skipping heavy/dot dirs, .git, and symlinks', async () => {
    const dir = makeTempDir('studio-listfiles-walk-')
    const outside = makeTempDir('studio-listfiles-outside-')
    writeFile(outside, 'secret.txt')
    writeFile(dir, 'a.txt')
    writeFile(dir, '.env')
    writeFile(dir, 'src/nested/b.ts')
    writeFile(dir, 'node_modules/pkg/index.js')
    writeFile(dir, 'dist/bundle.js')
    writeFile(dir, 'out/main.js')
    writeFile(dir, 'build/x.o')
    writeFile(dir, '.next/cache.json')
    writeFile(dir, 'target/debug/bin')
    writeFile(dir, 'coverage/lcov.info')
    writeFile(dir, '.venv/pyvenv.cfg')
    writeFile(dir, '__pycache__/mod.pyc')
    writeFile(dir, '.hidden/inside.txt')
    writeFile(dir, '.git/config')
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'escape-link'))
    symlinkSync(outside, join(dir, 'escape-dir'))

    const result = await listFilesInDirectory(dir)
    expect(result).toEqual({
      files: ['.env', 'a.txt', 'src/nested/b.ts'],
      dirs: ['src', 'src/nested'],
      truncated: false,
      source: 'walk',
    })
  })

  it('returns an empty walk result for missing, blank, or non-directory cwd without throwing', async () => {
    const dir = makeTempDir('studio-listfiles-missing-')
    const filePath = join(dir, 'plain.txt')
    writeFileSync(filePath, 'x\n')
    const empty: NodeFileListResult = { files: [], dirs: [], truncated: false, source: 'walk' }

    expect(await listFilesInDirectory(join(dir, 'does-not-exist'))).toEqual(empty)
    expect(await listFilesInDirectory('')).toEqual(empty)
    expect(await listFilesInDirectory('   ')).toEqual(empty)
    expect(await listFilesInDirectory(filePath)).toEqual(empty)
  })

  it('enforces the entry cap with truncated=true on both git and walk paths', async () => {
    const repo = initRepo()
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) writeFile(repo, name)
    git(repo, 'add', '.')

    const capped = await listFilesInDirectory(repo, { maxFiles: 2 })
    expect(capped).toEqual({ files: ['a.txt', 'b.txt'], dirs: [], truncated: true, source: 'git' })

    const exact = await listFilesInDirectory(repo, { maxFiles: 4 })
    expect(exact.truncated).toBe(false)
    expect(exact.files).toHaveLength(4)

    const plain = makeTempDir('studio-listfiles-cap-walk-')
    for (const name of ['a.txt', 'b.txt', 'c.txt']) writeFile(plain, name)
    const walkCapped = await listFilesInDirectory(plain, { maxFiles: 2 })
    expect(walkCapped.truncated).toBe(true)
    expect(walkCapped.files).toHaveLength(2)
    expect(walkCapped.source).toBe('walk')
  })

  it('enforces the UTF-8 path-byte cap with truncated=true', async () => {
    const repo = initRepo()
    writeFile(repo, 'aaaa.txt')
    writeFile(repo, 'bbbb.txt')
    git(repo, 'add', '.')

    const capped = await listFilesInDirectory(repo, { maxPathBytes: 10 })
    expect(capped).toEqual({ files: ['aaaa.txt'], dirs: [], truncated: true, source: 'git' })
    expect(MAX_NODE_FILES).toBe(20_000)
    expect(MAX_NODE_PATH_BYTES).toBe(1536 * 1024)
  })

  it('serves cached results within the TTL, refreshes on force, and expires after 5s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'))
    const dir = makeTempDir('studio-listfiles-cache-')
    writeFile(dir, 'first.txt')

    expect((await listFilesInDirectory(dir)).files).toEqual(['first.txt'])
    writeFile(dir, 'second.txt')

    const cached = await listFilesInDirectory(dir)
    expect(cached.files).toEqual(['first.txt'])

    const forced = await listFilesInDirectory(dir, { force: true })
    expect(forced.files).toEqual(['first.txt', 'second.txt'])

    writeFile(dir, 'third.txt')
    vi.setSystemTime(new Date('2026-12-24T00:00:04Z'))
    expect((await listFilesInDirectory(dir)).files).toEqual(['first.txt', 'second.txt'])

    vi.setSystemTime(new Date('2026-12-24T00:00:06Z'))
    expect((await listFilesInDirectory(dir)).files).toEqual([
      'first.txt',
      'second.txt',
      'third.txt',
    ])
  })

  it('bounds the cache to 32 entries and evicts the oldest cwd', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'))
    const parent = makeTempDir('studio-listfiles-lru-')
    const dirs: string[] = []
    for (let i = 0; i < 33; i += 1) {
      const sub = join(parent, `d${i}`)
      mkdirSync(sub)
      writeFile(sub, 'a.txt')
      dirs.push(sub)
    }
    for (const dir of dirs) await listFilesInDirectory(dir)

    writeFile(dirs[0] ?? '', 'b.txt')
    expect((await listFilesInDirectory(dirs[0] ?? '')).files).toEqual(['a.txt', 'b.txt'])
    writeFile(dirs[32] ?? '', 'c.txt')
    expect((await listFilesInDirectory(dirs[32] ?? '')).files).toEqual(['a.txt'])
  })
})

describe('node.listFiles RPC route', () => {
  it('is master-only, rejects unknown node ids, and returns the node cwd listing', async () => {
    const repo = initRepo()
    writeFile(repo, 'hello.ts')
    git(repo, 'add', '.')
    const { rpc, root, db } = await createRpcHarness(repo)

    await expect(rpc('node.listFiles', { node_id: root.id }, AGENT)).rejects.toThrow(/master/i)
    await expect(rpc('node.listFiles', { node_id: 'n-missing' })).rejects.toThrow()

    const result = (await rpc('node.listFiles', { node_id: root.id })) as NodeFileListResult
    expect(result).toEqual({ files: ['hello.ts'], dirs: [], truncated: false, source: 'git' })

    writeFile(repo, 'added.ts')
    const cached = (await rpc('node.listFiles', { node_id: root.id })) as NodeFileListResult
    expect(cached.files).toEqual(['hello.ts'])

    const forced = (await rpc('node.listFiles', {
      node_id: root.id,
      force: true,
    })) as NodeFileListResult
    expect(forced.files).toEqual(['added.ts', 'hello.ts'])

    db.db.prepare('UPDATE nodes SET cwd = ? WHERE id = ?').run(join(repo, 'gone'), root.id)
    const missing = (await rpc('node.listFiles', { node_id: root.id })) as NodeFileListResult
    expect(missing).toEqual({ files: [], dirs: [], truncated: false, source: 'walk' })
  })
})
