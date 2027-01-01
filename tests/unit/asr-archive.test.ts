import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

interface PinnedArchiveFile {
  name: string
  archiveMember: string
  bytes: number
  sha256: string
}

interface ArchiveModule {
  TAR_REQUIREMENT_MESSAGE: string
  normalizeArchivePath: (name: unknown) => string
  validateArchiveEntries: (
    names: string[],
    verboseLines: string[],
    opts?: { expectedRoot?: string }
  ) => { root: string; entries: Array<{ member: string; rel: string; kind: string }> }
  resolveArchiveMembers: (
    validated: ReturnType<ArchiveModule['validateArchiveEntries']>,
    files: PinnedArchiveFile[]
  ) => Array<PinnedArchiveFile & { member: string }>
  extractPinnedArchiveMembers: (opts: {
    archivePath: string
    archiveStem: string
    files: PinnedArchiveFile[]
    destDir: string
    listTar?: (p: string) => { names: string[]; verbose: string[] }
    streamMember?: (
      archivePath: string,
      member: string,
      destPath: string
    ) => Promise<{ bytes: number; sha256: string }>
  }) => Promise<Array<{ file: string; state: string }>>
}

const archiveMod = (await import(
  pathToFileURL(join(REPO_ROOT, 'scripts', 'asr-archive.mjs')).href
)) as ArchiveModule

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const MODE = '-rw-r--r--  0 owner group 4 Jan  1 00:00'
const row = (kind: string, path: string) => `${kind}rwxr-xr-x  0 owner group 0 Jan  1 00:00 ${path}`

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'asr-archive-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const pin = (name: string, archiveMember: string, content: string): PinnedArchiveFile => ({
  name,
  archiveMember,
  bytes: Buffer.byteLength(content),
  sha256: sha256(content),
})

const buildTarBz2 = (
  stem: string,
  files: Record<string, string>,
  extra?: (srcDir: string) => void
) => {
  const dir = makeTempDir()
  const src = join(dir, 'src', stem)
  mkdirSync(src, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const target = join(src, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  extra?.(src)
  const archivePath = join(dir, `${stem}.tar.bz2`)
  execFileSync('tar', ['-cjf', archivePath, '-C', join(dir, 'src'), stem])
  return archivePath
}

describe('archive path & listing validation', () => {
  it('normalizes single trailing dir slashes and rejects unsafe member names', () => {
    expect(archiveMod.normalizeArchivePath('root/a/b.bin')).toBe('root/a/b.bin')
    expect(archiveMod.normalizeArchivePath('root/dir/')).toBe('root/dir')
    expect(archiveMod.normalizeArchivePath('root/with space.bin')).toBe('root/with space.bin')
    for (const bad of [
      '',
      undefined,
      'root/../escape',
      '../up',
      '/abs/path',
      'C:/win/path',
      'c:\\win',
      'root\\nested',
      'root//double',
      'root/./same',
      '/',
      'root/\0nul',
      'root/bad\nname',
      'root/bad\rname',
      'root/bad\r',
      'root/del\u007f',
    ]) {
      expect(() => archiveMod.normalizeArchivePath(bad)).toThrow()
    }
  })

  it('enforces single root (matching expectedRoot), regular/dir types, and duplicate safety', () => {
    const fileRow = (path: string) => `${MODE} ${path}`
    const names = ['pkg/', 'pkg/a.bin', 'pkg/sub/', 'pkg/sub/b.bin']
    const verbose = [
      row('d', 'pkg/'),
      fileRow('pkg/a.bin'),
      row('d', 'pkg/sub/'),
      fileRow('pkg/sub/b.bin'),
    ]
    const ok = archiveMod.validateArchiveEntries(names, verbose, { expectedRoot: 'pkg' })
    expect(ok.root).toBe('pkg')
    expect(ok.entries.filter((e) => e.kind === 'file').map((e) => e.rel)).toEqual([
      'a.bin',
      'sub/b.bin',
    ])
    expect(() =>
      archiveMod.validateArchiveEntries(names, verbose, { expectedRoot: 'other' })
    ).toThrow(/escapes expected root/)
    expect(() =>
      archiveMod.validateArchiveEntries(['pkg/a.bin', 'other/b.bin'], [MODE, MODE])
    ).toThrow(/single top-level/)
    expect(() => archiveMod.validateArchiveEntries(['pkg'], [fileRow('pkg')])).toThrow(
      /single top-level|not under/
    )
    expect(() => archiveMod.validateArchiveEntries([], [])).toThrow(/empty/)
    expect(() => archiveMod.validateArchiveEntries(['pkg/', 'pkg/a'], [row('d', 'pkg/')])).toThrow(
      /mismatch/
    )
  })

  it('rejects symlinks, hardlinks, devices/pipes, unknown rows and duplicate/colliding files', () => {
    const fileRow = (path: string) => `${MODE} ${path}`
    const symlinkRow = 'lrwxr-xr-x  0 o g 0 Jan  1 00:00 pkg/a -> target'
    expect(() => archiveMod.validateArchiveEntries(['pkg/a'], [symlinkRow])).toThrow(/link/)
    expect(() =>
      archiveMod.validateArchiveEntries(
        ['pkg/a'],
        [`hrw-r--r--  0 o g 0 Jan  1 00:00 pkg/a link to pkg/b`]
      )
    ).toThrow(/link/)
    expect(() => archiveMod.validateArchiveEntries(['pkg/dev'], [row('b', 'pkg/dev')])).toThrow(
      /special/
    )
    expect(() =>
      archiveMod.validateArchiveEntries(['pkg/a'], [`prw-r--r--  0 o g 0 Jan  1 00:00 pkg/a`])
    ).toThrow(/special/)
    expect(() => archiveMod.validateArchiveEntries(['pkg/a'], ['garbage'])).toThrow(/unknown/)
    expect(() =>
      archiveMod.validateArchiveEntries(
        ['pkg/A.bin', 'pkg/a.bin'],
        [fileRow('pkg/A.bin'), fileRow('pkg/a.bin')]
      )
    ).toThrow(/duplicate/)
    expect(() =>
      archiveMod.validateArchiveEntries(['pkg/x', 'pkg/x/'], [fileRow('pkg/x'), row('d', 'pkg/x/')])
    ).toThrow(/conflicts/)
    const validated = archiveMod.validateArchiveEntries(['pkg/enc.bin'], [fileRow('pkg/enc.bin')])
    const pinned = pin('local.onnx', 'enc.bin', 'data')
    expect(archiveMod.resolveArchiveMembers(validated, [pinned])).toMatchObject([
      { member: 'pkg/enc.bin', name: 'local.onnx' },
    ])
    expect(() =>
      archiveMod.resolveArchiveMembers(validated, [pin('x', 'missing.bin', 'd')])
    ).toThrow(/pinned member missing/)
  })
})

describe('pinned archive extraction (synthetic .tar.bz2 built at test time)', () => {
  it('extracts only pinned members under local names with byte+sha checks and no leftovers', async () => {
    const stem = 'fake-model-2026-01-01'
    const archivePath = buildTarBz2(stem, {
      'enc-int8.onnx': 'encoder-bytes',
      'tok.txt': 't\n1 2\n',
      'dir/my file.txt': 'keep',
      'unused.bin': 'unused',
    })
    const dest = join(makeTempDir(), 'out')
    const files = [
      pin('encoder.int8.onnx', 'enc-int8.onnx', 'encoder-bytes'),
      pin('tokens.txt', 'tok.txt', 't\n1 2\n'),
      pin('spaced.txt', 'dir/my file.txt', 'keep'),
    ]
    const results = await archiveMod.extractPinnedArchiveMembers({
      archivePath,
      archiveStem: stem,
      files,
      destDir: dest,
    })
    expect(results.map((r) => r.file)).toEqual(files.map((f) => f.name))
    expect(readdirSync(dest).sort()).toEqual(['encoder.int8.onnx', 'spaced.txt', 'tokens.txt'])
    expect(readFileSync(join(dest, 'encoder.int8.onnx'), 'utf8')).toBe('encoder-bytes')
    expect(readFileSync(join(dest, 'spaced.txt'), 'utf8')).toBe('keep')
    expect(existsSync(join(dest, 'unused.bin'))).toBe(false)
    for (const file of readdirSync(dest)) {
      expect(file.endsWith('.partial')).toBe(false)
      expect(lstatSync(join(dest, file)).isFile()).toBe(true)
    }
  })

  it('fails hard and cleans partial files on size/sha mismatch or stream failure', async () => {
    const stem = 'fake-model-bad'
    const archivePath = buildTarBz2(stem, { 'a.bin': 'real-bytes' })
    const dest = join(makeTempDir(), 'out')
    await expect(
      archiveMod.extractPinnedArchiveMembers({
        archivePath,
        archiveStem: stem,
        files: [pin('a.bin', 'a.bin', 'tampered!!')],
        destDir: dest,
      })
    ).rejects.toThrow(/SHA-256 mismatch|bytes/)
    await expect(
      archiveMod.extractPinnedArchiveMembers({
        archivePath,
        archiveStem: stem,
        files: [{ ...pin('a.bin', 'a.bin', 'real-bytes'), bytes: 99 }],
        destDir: dest,
      })
    ).rejects.toThrow(/expected 99/)
    await expect(
      archiveMod.extractPinnedArchiveMembers({
        archivePath,
        archiveStem: stem,
        files: [pin('a.bin', 'a.bin', 'real-bytes')],
        destDir: dest,
        streamMember: async (_a, _m, destPath) => {
          writeFileSync(destPath, 'half')
          throw new Error('boom')
        },
      })
    ).rejects.toThrow(/boom/)
    expect(readdirSync(dest)).toEqual([])
    expect(readFileSync(archivePath).byteLength).toBeGreaterThan(0)
  })

  it('surfaces clear tar requirement errors and fails before writing on rejected archives', async () => {
    const dest = join(makeTempDir(), 'out')
    const stem = 'fake-model-root'
    const archivePath = buildTarBz2(stem, { 'a.bin': 'x' })
    const corrupt = join(makeTempDir(), 'corrupt.tar.bz2')
    writeFileSync(corrupt, 'not a bzip2 stream')
    const requirementPrefix = archiveMod.TAR_REQUIREMENT_MESSAGE.slice(0, 24)
    await expect(
      archiveMod.extractPinnedArchiveMembers({
        archivePath: corrupt,
        archiveStem: stem,
        files: [pin('a.bin', 'a.bin', 'x')],
        destDir: dest,
      })
    ).rejects.toThrow(new RegExp(requirementPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    expect(existsSync(dest)).toBe(false)
    await expect(
      archiveMod.extractPinnedArchiveMembers({
        archivePath,
        archiveStem: 'wrong-root',
        files: [pin('a.bin', 'a.bin', 'x')],
        destDir: dest,
      })
    ).rejects.toThrow(/escapes expected root/)
    expect(existsSync(dest)).toBe(false)
  })

  it.runIf(process.platform !== 'win32')(
    'refuses archives containing symlinks (bsdtar -xO silently emits 0 bytes otherwise)',
    async () => {
      const stem = 'fake-model-symlink'
      const archivePath = buildTarBz2(stem, { 'real.bin': 'payload' }, (src) => {
        symlinkSync('real.bin', join(src, 'alias.bin'))
      })
      const dest = join(makeTempDir(), 'out')
      await expect(
        archiveMod.extractPinnedArchiveMembers({
          archivePath,
          archiveStem: stem,
          files: [pin('alias.bin', 'alias.bin', 'payload'), pin('real.bin', 'real.bin', 'payload')],
          destDir: dest,
        })
      ).rejects.toThrow(/\(link\)/)
      expect(existsSync(dest)).toBe(false)
    }
  )
})
