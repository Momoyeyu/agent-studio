import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const FETCH_SCRIPTS = ['fetch-voice-model.mjs', 'asr-archive.mjs', 'sherpa-path-patch.mjs']

interface PinnedFile {
  name: string
  remoteName?: string
  archiveMember?: string
  bytes: number
  sha256: string
}

interface AsrFile extends PinnedFile {
  from: string
}

interface SherpaArchive extends PinnedFile {
  target: string
  patchPaths: boolean
}

interface FetchVoiceModule {
  cachedFileState: (dir: string, file: PinnedFile) => { path: string; state: string }
  voiceFileUrl: (file: AsrFile) => string
  ensurePinnedFiles: (
    files: PinnedFile[],
    destDir: string,
    urlOf: (file: PinnedFile) => string,
    opts: { checkOnly: boolean }
  ) => Promise<Array<{ file: string; state: string }>>
  ensureAsrModel: (opts?: {
    destDir?: string
    archiveDir?: string
    files?: AsrFile[]
    archive?: {
      name: string
      stem: string
      releaseTag: string
      url: string
      bytes: number
      sha256: string
    }
    checkOnly?: boolean
    archiveDeps?: { listTar?: () => { names: string[]; verbose: string[] } }
  }) => Promise<Array<{ file: string; state: string; archive?: boolean }>>
  replaceAllBytes: (input: Buffer, from: string, to: string) => { buffer: Buffer; count: number }
  patchTreePaths: (
    root: string,
    opts?: { from?: string; to?: string; forbid?: string }
  ) => { filesPatched: number; replacements: number; filesScanned: number }
  archivesForTargets: (all: boolean) => SherpaArchive[]
  ASR_FILES: readonly AsrFile[]
  ASR_RESOURCE_PATHS: readonly string[]
  X_ASR_ARCHIVE: FetchArchivePin
  X_ASR_PROVENANCE: {
    upstreamRepo: string
    upstreamCommit: string
    upstreamLicenseBlobSha: string
    hfModelRepo: string
    hfRevision: string
    verifiedAt: string
  }
  SHERPA_ARCHIVES: SherpaArchive[]
  PATCH_FROM: string
  PATCH_TO: string
}

type FetchArchivePin = {
  name: string
  stem: string
  releaseTag: string
  url: string
  bytes: number
  sha256: string
}

interface PackageTauriModule {
  PACKAGE_SIZE_CAP_BYTES: number
  assertPackageSizeWithinCap: (bytes: number, label: string, cap?: number) => void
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
  const dir = mkdtempSync(join(tmpdir(), 'voice-fetch-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('byte-length-preserving path patch', () => {
  it('pins the replacement pair, patches all matches, rejects length drift and surviving needles', () => {
    expect(Buffer.byteLength(fetchMod.PATCH_FROM)).toBe(19)
    expect(fetchMod.PATCH_FROM).toBe('/Users/runner/work/')
    expect(fetchMod.PATCH_TO).toBe('/build/sherpa-onnx/')
    const input = Buffer.from(`aa${fetchMod.PATCH_FROM}x/cc${fetchMod.PATCH_FROM}y`)
    const { buffer, count } = fetchMod.replaceAllBytes(
      input,
      fetchMod.PATCH_FROM,
      fetchMod.PATCH_TO
    )
    expect(count).toBe(2)
    expect(buffer.length).toBe(input.length)
    expect(buffer.includes('/Users/')).toBe(false)
    expect(buffer.toString()).toBe(`aa${fetchMod.PATCH_TO}x/cc${fetchMod.PATCH_TO}y`)
    expect(
      fetchMod.replaceAllBytes(Buffer.from('clean'), fetchMod.PATCH_FROM, fetchMod.PATCH_TO).count
    ).toBe(0)
    expect(() => fetchMod.replaceAllBytes(Buffer.from('abc'), '/aa/', '/longer/')).toThrow(
      /length mismatch/
    )
    expect(() => fetchMod.replaceAllBytes(Buffer.from('abc'), '', '/x/')).toThrow(/empty/)

    const dir = makeTempDir()
    writeFileSync(join(dir, 'libtiny.a'), Buffer.from(`\0${fetchMod.PATCH_FROM}onnx\0`))
    writeFileSync(join(dir, 'clean.a'), Buffer.from('no paths'))
    expect(fetchMod.patchTreePaths(dir)).toEqual({
      filesPatched: 1,
      replacements: 1,
      filesScanned: 2,
    })
    writeFileSync(join(dir, 'dirty.a'), Buffer.from('/Users/someone/else'))
    expect(() => fetchMod.patchTreePaths(dir)).toThrow(/Forbidden "\/Users\/" remains/)
  })
})

describe('pinned cache validation', () => {
  it('reports missing, size mismatch, sha256 mismatch and ok', () => {
    const dir = makeTempDir()
    const pin = { name: 'blob.bin', bytes: 4, sha256: sha256('test') }
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('missing')
    writeFileSync(join(dir, 'blob.bin'), 'te')
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('size mismatch (2 != 4)')
    writeFileSync(join(dir, 'blob.bin'), 'nope')
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('sha256 mismatch')
    writeFileSync(join(dir, 'blob.bin'), 'test')
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('ok')
  })

  it('keeps the ASR contract, official archive, provenance and sherpa pins well-formed', () => {
    const shaRe = /^[0-9a-f]{64}$/
    expect(fetchMod.ASR_FILES.map((file) => file.name)).toEqual([
      'encoder.int8.onnx',
      'decoder.onnx',
      'joiner.int8.onnx',
      'tokens.txt',
      'silero_vad.onnx',
      'SILERO_VAD_LICENSE.md',
      'X_ASR_LICENSE.txt',
    ])
    expect(
      fetchMod.ASR_FILES.map((file) => [file.from, file.archiveMember ?? file.remoteName ?? null])
    ).toEqual([
      ['xasrArchive', 'encoder-epoch-99-avg-1.int8.onnx'],
      ['xasrArchive', 'decoder-epoch-99-avg-1.onnx'],
      ['xasrArchive', 'joiner-epoch-99-avg-1.int8.onnx'],
      ['xasrArchive', 'tokens.txt'],
      ['vad', 'silero_vad_v5.onnx'],
      ['vadLicense', 'LICENSE'],
      ['xasrLicense', 'LICENSE'],
    ])
    for (const file of [
      ...fetchMod.ASR_FILES,
      fetchMod.X_ASR_ARCHIVE,
      ...fetchMod.SHERPA_ARCHIVES,
    ]) {
      expect(file.sha256).toMatch(shaRe)
      expect(file.bytes).toBeGreaterThan(0)
    }
    expect(fetchMod.X_ASR_ARCHIVE).toMatchObject({
      stem: 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03',
      releaseTag: 'asr-models',
      bytes: 136396739,
      sha256: '5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224',
    })
    expect(fetchMod.X_ASR_ARCHIVE.url).toBe(
      `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${fetchMod.X_ASR_ARCHIVE.name}`
    )
    expect(fetchMod.X_ASR_PROVENANCE.upstreamRepo).toBe('Gilgamesh-J/X-ASR')
    expect(fetchMod.X_ASR_PROVENANCE.upstreamCommit).toMatch(/^[0-9a-f]{40}$/)
    expect(fetchMod.X_ASR_PROVENANCE.upstreamLicenseBlobSha).toMatch(/^[0-9a-f]{40}$/)
    expect(fetchMod.X_ASR_PROVENANCE.hfRevision).toMatch(/^[0-9a-f]{40}$/)
    expect(fetchMod.X_ASR_PROVENANCE.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(fetchMod.SHERPA_ARCHIVES.map((archive) => [archive.name, archive.patchPaths])).toEqual([
      ['sherpa-onnx-v2.0.4-osx-arm64-static-lib.tar.bz2', true],
      ['sherpa-onnx-v2.0.4-win-x64-static-MT-Release-lib.tar.bz2', false],
    ])
  })

  it('resolves pinned official URLs only (never HF mirror exports) and rejects archive members', () => {
    const byName = new Map(fetchMod.ASR_FILES.map((file) => [file.name, file]))
    expect(fetchMod.voiceFileUrl(byName.get('silero_vad.onnx')!)).toBe(
      'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad_v5.onnx'
    )
    expect(fetchMod.voiceFileUrl(byName.get('SILERO_VAD_LICENSE.md')!)).toBe(
      'https://huggingface.co/onnx-community/silero-vad/resolve/e71cae966052b992a7eca6b17738916ce0eca4ec/LICENSE'
    )
    expect(fetchMod.voiceFileUrl(byName.get('X_ASR_LICENSE.txt')!)).toBe(
      `https://raw.githubusercontent.com/Gilgamesh-J/X-ASR/${fetchMod.X_ASR_PROVENANCE.upstreamCommit}/LICENSE`
    )
    expect(() => fetchMod.voiceFileUrl(byName.get('encoder.int8.onnx')!)).toThrow(/archive-sourced/)
    const scriptSrc = readFileSync(join(REPO_ROOT, 'scripts', 'fetch-voice-model.mjs'), 'utf8')
    expect(scriptSrc).not.toMatch(
      /funasr|FunAudioLLM|modelscope|csukuangfj2|MODEL_LICENSE\.md|SENSEVOICE_|model\.int8|use_itn/i
    )
    const legacyMentions = [...scriptSrc.matchAll(/sensevoice/gi)].length
    expect(legacyMentions).toBe(1)
    expect(scriptSrc).toContain("LEGACY_VOICE_SUBDIR = 'sensevoice'")
  })

  it('caches downloads under local names (remoteName mapping) and skips re-download', async () => {
    const dir = makeTempDir()
    const file: AsrFile = {
      name: 'silero_vad.onnx',
      from: 'vad',
      remoteName: 'silero_vad_v5.onnx',
      bytes: 4,
      sha256: sha256('test'),
    }
    const fetchMock = vi.fn(async () => new Response('test'))
    vi.stubGlobal('fetch', fetchMock)
    const urlOf = (entry: PinnedFile) => fetchMod.voiceFileUrl({ ...file, ...entry })
    expect(await fetchMod.ensurePinnedFiles([file], dir, urlOf, { checkOnly: false })).toEqual([
      { file: 'silero_vad.onnx', state: 'downloaded' },
    ])
    expect(String((fetchMock.mock.calls as unknown as [[string]])[0]?.[0])).toContain(
      'silero_vad_v5.onnx'
    )
    expect(existsSync(join(dir, 'silero_vad_v5.onnx'))).toBe(false)
    expect(existsSync(join(dir, 'silero_vad.onnx.partial'))).toBe(false)
    expect(await fetchMod.ensurePinnedFiles([file], dir, urlOf, { checkOnly: false })).toEqual([
      { file: 'silero_vad.onnx', state: 'cached' },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('scopes sherpa archives to the host target by default and to all with --all', () => {
    const host = fetchMod.archivesForTargets(false)
    const all = fetchMod.archivesForTargets(true)
    expect(all.length).toBe(2)
    expect(host.length).toBeLessThanOrEqual(1)
    for (const archive of host) {
      expect(archive.target).toBe(`${process.platform}-${process.arch}`)
    }
  })

  it('--check runs offline (no network) and reports missing contract files', () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, 'scripts'))
    for (const name of FETCH_SCRIPTS) {
      copyFileSync(join(REPO_ROOT, 'scripts', name), join(dir, 'scripts', name))
    }
    const scriptCopy = realpathSync(join(dir, 'scripts', 'fetch-voice-model.mjs'))
    let stdout = ''
    let code = 0
    try {
      stdout = execFileSync(process.execPath, [scriptCopy, '--check'], { encoding: 'utf8' })
    } catch (err) {
      const failed = err as { status?: number; stdout?: string; stderr?: string }
      code = failed.status ?? 1
      stdout = `${failed.stdout ?? ''}${failed.stderr ?? ''}`
    }
    expect(code).toBe(1)
    expect(stdout).toContain('"state": "missing"')
    expect(stdout).toContain('encoder.int8.onnx')
    expect(stdout).toContain('X_ASR_LICENSE.txt')
    expect(stdout).toContain('Voice artifact cache incomplete')
  })
})

describe('package size cap (EST-calibrated)', () => {
  it('passes at exactly the cap, fails one byte over with exact numbers', () => {
    expect(pkgMod.PACKAGE_SIZE_CAP_BYTES).toBe(300_000_000)
    expect(() => pkgMod.assertPackageSizeWithinCap(300_000_000, 'pkg.dmg')).not.toThrow()
    expect(() => pkgMod.assertPackageSizeWithinCap(1, 'pkg.dmg')).not.toThrow()
    expect(() => pkgMod.assertPackageSizeWithinCap(300_000_001, 'pkg.dmg')).toThrow(
      'pkg.dmg is 300000001 bytes, exceeding the 300000000-byte package cap by 1 bytes'
    )
  })

  it('stages a smaller model set than the retired recognizer (EST-calibrated DMG under cap)', () => {
    // [VERIFIED-UDZO-calibrated EST] (#17 compression/size estimates; not measured on new builds):
    // offline X-ASR(+VAD) UDZO set 138,219,637 B -> DMG_est ≈ 203.4 MB (−30.4M vs retired DMG_est
    // ≈ 233.8M); precision ±1 MB + ~1–2 MB drift since v0.10.0. Raw totals below are verified from pins.
    const rawStaged = fetchMod.ASR_FILES.reduce((sum, file) => sum + file.bytes, 0)
    const retiredRawExVad = 239_233_841 + 315_894 + 9_525
    const swapRawExVad = fetchMod.ASR_FILES.filter((file) => file.from === 'xasrArchive').reduce(
      (sum, file) => sum + file.bytes,
      fetchMod.ASR_FILES.find((file) => file.name === 'X_ASR_LICENSE.txt')!.bytes
    )
    expect(rawStaged).toBeLessThan(178_000_000)
    expect(retiredRawExVad - swapRawExVad).toBeGreaterThan(60_000_000)
    expect(() => pkgMod.assertPackageSizeWithinCap(203_400_000, 'DMG EST')).not.toThrow()
    expect(pkgMod.PACKAGE_SIZE_CAP_BYTES - 203_400_000).toBeGreaterThan(90_000_000)
  })
})
