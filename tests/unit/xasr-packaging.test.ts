import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

interface PinnedFile {
  name: string
  bytes: number
  sha256: string
}

interface AsrFile extends PinnedFile {
  from: string
  remoteName?: string
  archiveMember?: string
}

interface ArchivePin {
  name: string
  stem: string
  releaseTag: string
  url: string
  bytes: number
  sha256: string
}

interface FetchVoiceModule {
  ensureAsrModel: (opts?: {
    destDir?: string
    archiveDir?: string
    files?: AsrFile[]
    archive?: ArchivePin
    checkOnly?: boolean
    archiveDeps?: { listTar?: () => { names: string[]; verbose: string[] } }
  }) => Promise<Array<{ file: string; state: string; archive?: boolean }>>
  ASR_FILES: readonly AsrFile[]
  ASR_RESOURCE_PATHS: readonly string[]
  X_ASR_PROVENANCE: { upstreamCommit: string }
}

interface PackageTauriModule {
  requiredAppResources: (
    platform?: NodeJS.Platform,
    opts?: { requireNode?: boolean; voice?: boolean }
  ) => string[]
  voiceModelStaged: (repoRoot: string, files?: PinnedFile[]) => boolean
  verifyStagedVoiceContract: (
    repoRoot: string,
    files?: PinnedFile[]
  ) => { staged: boolean; problems: string[] }
}

const importScript = async <T>(relPath: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, relPath)).href)) as T

const fetchMod = await importScript<FetchVoiceModule>('scripts/fetch-voice-model.mjs')
const pkgMod = await importScript<PackageTauriModule>('scripts/package-tauri.mjs')

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'xasr-packaging-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const asrPin = (name: string, from: string, content: string, archiveMember?: string): AsrFile => ({
  name,
  from,
  ...(archiveMember ? { archiveMember } : {}),
  bytes: Buffer.byteLength(content),
  sha256: sha256(content),
})

const buildFakeArchive = (stem: string, members: Record<string, string>) => {
  const dir = makeTempDir()
  mkdirSync(join(dir, stem), { recursive: true })
  for (const [rel, content] of Object.entries(members)) {
    writeFileSync(join(dir, stem, rel), content)
  }
  const path = join(dir, `${stem}.tar.bz2`)
  execFileSync('tar', ['-cjf', path, '-C', dir, stem])
  const data = readFileSync(path)
  return {
    data,
    pin: {
      name: `${stem}.tar.bz2`,
      stem,
      releaseTag: 'test-tag',
      url: 'https://example.invalid/a.tar.bz2',
      bytes: data.byteLength,
      sha256: sha256(data),
    } satisfies ArchivePin,
  }
}

describe('archive-backed ensureAsrModel (synthetic offline archive + stubbed fetch)', () => {
  const fakeSet = () => {
    const stem = 'fake-x-asr'
    const { data, pin } = buildFakeArchive(stem, {
      'enc.up': 'enc-ok',
      'dec.up': 'dec-ok',
      'extra.bin': 'ignored',
    })
    const files = [
      asrPin('encoder.int8.onnx', 'xasrArchive', 'enc-ok', 'enc.up'),
      asrPin('decoder.onnx', 'xasrArchive', 'dec-ok', 'dec.up'),
      asrPin('X_ASR_LICENSE.txt', 'xasrLicense', 'apache-text'),
    ]
    return { data, archive: pin, files, stem }
  }

  const stubArchiveFetch = (archiveData: Buffer, license: string) =>
    vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('.tar.bz2')) return new Response(new Uint8Array(archiveData))
      if (url.includes('/Gilgamesh-J/X-ASR/')) return new Response(license)
      throw new Error(`unexpected URL ${url}`)
    })

  it('downloads official archive + license, extracts verified members, then skips tar when cached', async () => {
    const { data, archive, files } = fakeSet()
    const destDir = join(makeTempDir(), 'asr')
    const archiveDir = join(makeTempDir(), 'xasr')
    const fetchMock = stubArchiveFetch(data, 'apache-text')
    vi.stubGlobal('fetch', fetchMock)
    const first = await fetchMod.ensureAsrModel({ destDir, archiveDir, files, archive })
    expect(first).toEqual([
      { file: 'X_ASR_LICENSE.txt', state: 'downloaded' },
      { file: archive.name, state: 'downloaded', archive: true },
      { file: 'encoder.int8.onnx', state: 'extracted' },
      { file: 'decoder.onnx', state: 'extracted' },
    ])
    expect(readdirSync(destDir).sort()).toEqual([
      'X_ASR_LICENSE.txt',
      'decoder.onnx',
      'encoder.int8.onnx',
    ])
    expect(readFileSync(join(destDir, 'encoder.int8.onnx'), 'utf8')).toBe('enc-ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const urls = (fetchMock.mock.calls as unknown as Array<[string]>).map((call) => String(call[0]))
    expect(urls).toContain(archive.url)
    expect(
      urls.some((u) => u.includes(`/${fetchMod.X_ASR_PROVENANCE.upstreamCommit}/LICENSE`))
    ).toBe(true)

    const listTar = vi.fn(() => {
      throw new Error('tar must not be needed for cached verified sets')
    })
    const second = await fetchMod.ensureAsrModel({
      destDir,
      archiveDir,
      files,
      archive,
      archiveDeps: { listTar },
    })
    expect(second.map((r) => r.state)).toEqual(['cached', 'cached', 'cached'])
    expect(listTar).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps --check fully offline, self-repairs tampered files, and fails hard on bad archives', async () => {
    const { data, archive, files } = fakeSet()
    const destDir = join(makeTempDir(), 'asr')
    const archiveDir = join(makeTempDir(), 'xasr')
    const listTar = vi.fn(() => {
      throw new Error('offline check must not invoke tar')
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline check must not fetch')
      })
    )
    const checked = await fetchMod.ensureAsrModel({
      destDir,
      archiveDir,
      files,
      archive,
      checkOnly: true,
      archiveDeps: { listTar },
    })
    expect(checked.every((r) => r.state === 'missing')).toBe(true)
    expect(listTar).not.toHaveBeenCalled()

    vi.stubGlobal('fetch', stubArchiveFetch(data, 'apache-text'))
    await fetchMod.ensureAsrModel({ destDir, archiveDir, files, archive })
    writeFileSync(join(destDir, 'encoder.int8.onnx'), 'bad')
    writeFileSync(join(destDir, 'X_ASR_LICENSE.txt'), 'tampered-license!')
    const repaired = await fetchMod.ensureAsrModel({ destDir, archiveDir, files, archive })
    expect(repaired.map((r) => [r.file, r.state])).toEqual([
      ['X_ASR_LICENSE.txt', 'downloaded'],
      [archive.name, 'cached'],
      ['encoder.int8.onnx', 'extracted'],
      ['decoder.onnx', 'extracted'],
    ])
    expect(readFileSync(join(destDir, 'encoder.int8.onnx'), 'utf8')).toBe('enc-ok')

    const bad = fakeSet()
    const badArchiveDir = join(makeTempDir(), 'xasr-bad')
    await expect(
      (async () => {
        vi.stubGlobal('fetch', stubArchiveFetch(bad.data, 'apache-text'))
        await fetchMod.ensureAsrModel({
          destDir: join(makeTempDir(), 'asr-bad'),
          archiveDir: badArchiveDir,
          files: bad.files,
          archive: { ...bad.archive, sha256: '0'.repeat(64) },
        })
      })()
    ).rejects.toThrow(/SHA-256 mismatch/)
    expect(existsSync(join(badArchiveDir, bad.archive.name))).toBe(false)
  })
})

describe('voice packaging wiring', () => {
  const voiceResources = [
    'runtime/voice/asr/encoder.int8.onnx',
    'runtime/voice/asr/decoder.onnx',
    'runtime/voice/asr/joiner.int8.onnx',
    'runtime/voice/asr/tokens.txt',
    'runtime/voice/asr/silero_vad.onnx',
    'runtime/voice/asr/SILERO_VAD_LICENSE.md',
    'runtime/voice/asr/X_ASR_LICENSE.txt',
  ]

  it('matches the shared contract list (ASR_RESOURCE_PATHS)', () => {
    expect([...fetchMod.ASR_RESOURCE_PATHS].sort()).toEqual([...voiceResources].sort())
  })

  it.each([
    'darwin',
    'win32',
  ] as const)('adds all seven voice resources on %s only when voice is staged', (platform) => {
    const plain = pkgMod.requiredAppResources(platform)
    const voiced = pkgMod.requiredAppResources(platform, { voice: true })
    for (const rel of voiceResources) expect(plain).not.toContain(rel)
    expect(voiced).toEqual(expect.arrayContaining(voiceResources))
    expect(voiced.length).toBe(plain.length + voiceResources.length)
    expect(voiced.join('\n')).not.toMatch(/sensevoice|MODEL_LICENSE\.md|model\.int8/)
  })

  it('verifies the staged contract loudly (missing/tamper problems, stale legacy dir rejected)', () => {
    const repoRoot = makeTempDir()
    const files: PinnedFile[] = [
      { name: 'encoder.int8.onnx', bytes: 4, sha256: sha256('enc1') },
      { name: 'X_ASR_LICENSE.txt', bytes: 3, sha256: sha256('lic') },
    ]
    expect(pkgMod.voiceModelStaged(repoRoot, files)).toBe(false)
    expect(pkgMod.verifyStagedVoiceContract(repoRoot, files)).toEqual({
      staged: false,
      problems: [],
    })
    const stagedDir = join(repoRoot, '.tauri-staging', 'runtime', 'voice', 'asr')
    mkdirSync(stagedDir, { recursive: true })
    writeFileSync(join(stagedDir, 'encoder.int8.onnx'), 'enc1')
    writeFileSync(join(stagedDir, 'X_ASR_LICENSE.txt'), 'lic')
    expect(pkgMod.voiceModelStaged(repoRoot, files)).toBe(true)
    expect(pkgMod.verifyStagedVoiceContract(repoRoot, files)).toEqual({
      staged: true,
      problems: [],
    })
    writeFileSync(join(stagedDir, 'encoder.int8.onnx'), 'bad!')
    const tampered = pkgMod.verifyStagedVoiceContract(repoRoot, files)
    expect(tampered.problems).toEqual(['encoder.int8.onnx (sha256 mismatch)'])
    mkdirSync(join(repoRoot, '.tauri-staging', 'runtime', 'voice', 'sensevoice'))
    expect(pkgMod.voiceModelStaged(repoRoot, files)).toBe(true)
    expect(() => pkgMod.verifyStagedVoiceContract(repoRoot, files)).toThrow(/Stale legacy staged/)
  })
})
