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

interface PinnedFile {
  name: string
  remoteName?: string
  bytes: number
  sha256: string
}

interface SenseVoiceFile extends PinnedFile {
  from: string
}

interface SherpaArchive extends PinnedFile {
  target: string
  patchPaths: boolean
}

interface FetchVoiceModule {
  cachedFileState: (dir: string, file: PinnedFile) => { path: string; state: string }
  voiceFileUrl: (file: SenseVoiceFile) => string
  ensurePinnedFiles: (
    files: PinnedFile[],
    destDir: string,
    urlOf: (file: PinnedFile) => string,
    opts: { checkOnly: boolean }
  ) => Promise<Array<{ file: string; state: string }>>
  replaceAllBytes: (input: Buffer, from: string, to: string) => { buffer: Buffer; count: number }
  patchTreePaths: (
    root: string,
    opts?: { from?: string; to?: string; forbid?: string }
  ) => { filesPatched: number; replacements: number; filesScanned: number }
  archivesForTargets: (all: boolean) => SherpaArchive[]
  SENSEVOICE_FILES: SenseVoiceFile[]
  SHERPA_ARCHIVES: SherpaArchive[]
  WINDOWS_VOICE_DLLS: PinnedFile[]
  PATCH_FROM: string
  PATCH_TO: string
}

interface PackageTauriModule {
  PACKAGE_SIZE_CAP_BYTES: number
  assertPackageSizeWithinCap: (bytes: number, label: string, cap?: number) => void
  buildTauriArgs: (input: {
    channel: string
    bundles?: string
    version: string
    platform?: NodeJS.Platform
    voiceDlls?: boolean
  }) => string[]
  requiredAppResources: (
    platform?: NodeJS.Platform,
    opts?: { requireNode?: boolean; voice?: boolean }
  ) => string[]
}

const importScript = async <T>(relPath: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, relPath)).href)) as T

const fetchMod = await importScript<FetchVoiceModule>('scripts/fetch-voice-model.mjs')
const pkgMod = await importScript<PackageTauriModule>('scripts/package-tauri.mjs')

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-fetch-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('byte-length-preserving path patch', () => {
  it('pins the replacement pair to equal byte length', () => {
    expect(Buffer.byteLength(fetchMod.PATCH_FROM)).toBe(19)
    expect(Buffer.byteLength(fetchMod.PATCH_TO)).toBe(Buffer.byteLength(fetchMod.PATCH_FROM))
    expect(fetchMod.PATCH_FROM).toBe('/Users/runner/work/')
    expect(fetchMod.PATCH_TO).toBe('/build/sherpa-onnx/')
  })

  it('replaces every occurrence, preserves length, leaves zero forbidden bytes', () => {
    const input = Buffer.from(`aa${fetchMod.PATCH_FROM}onnx/build/cc${fetchMod.PATCH_FROM}x/y.zz`)
    const { buffer, count } = fetchMod.replaceAllBytes(
      input,
      fetchMod.PATCH_FROM,
      fetchMod.PATCH_TO
    )
    expect(count).toBe(2)
    expect(buffer.length).toBe(input.length)
    expect(buffer.includes('/Users/')).toBe(false)
    expect(buffer.toString()).toBe('aa/build/sherpa-onnx/onnx/build/cc/build/sherpa-onnx/x/y.zz')
  })

  it('returns the input untouched when nothing matches', () => {
    const input = Buffer.from('clean binary \0 payload')
    const { buffer, count } = fetchMod.replaceAllBytes(
      input,
      '/Users/runner/work/',
      '/build/sherpa-onnx/'
    )
    expect(count).toBe(0)
    expect(buffer.equals(input)).toBe(true)
  })

  it('rejects replacements of different byte length', () => {
    expect(() => fetchMod.replaceAllBytes(Buffer.from('abc'), '/aa/', '/longer/')).toThrow(
      /length mismatch/
    )
    expect(() => fetchMod.replaceAllBytes(Buffer.from('abc'), '', '/x/')).toThrow(/empty/)
  })

  it('patches a synthetic tree and fails if a forbidden needle survives', () => {
    const dir = makeTempDir()
    mkdirSync(join(dir, 'lib'), { recursive: true })
    const lib = join(dir, 'lib', 'libtiny.a')
    writeFileSync(lib, Buffer.from(`\0${fetchMod.PATCH_FROM}onnx\0`))
    const untouched = join(dir, 'lib', 'libclean.a')
    writeFileSync(untouched, Buffer.from('no paths here'))
    const stats = fetchMod.patchTreePaths(dir)
    expect(stats.filesPatched).toBe(1)
    expect(stats.replacements).toBe(1)
    expect(stats.filesScanned).toBe(2)
    expect(readFileSync(lib).length).toBe(Buffer.byteLength(`\0${fetchMod.PATCH_TO}onnx\0`))

    const dirty = join(dir, 'lib', 'libdirty.a')
    writeFileSync(dirty, Buffer.from('/Users/someone/else/project'))
    expect(() => fetchMod.patchTreePaths(dir)).toThrow(/Forbidden "\/Users\/" remains/)
  })
})

describe('pinned cache validation', () => {
  const pin = {
    name: 'blob.bin',
    bytes: 4,
    sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  } // "test"

  it('reports missing, size mismatch, sha256 mismatch and ok', () => {
    const dir = makeTempDir()
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('missing')

    writeFileSync(join(dir, 'blob.bin'), Buffer.from('te'))
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('size mismatch (2 != 4)')

    writeFileSync(join(dir, 'blob.bin'), Buffer.from('nope'))
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('sha256 mismatch')

    writeFileSync(join(dir, 'blob.bin'), Buffer.from('test'))
    expect(fetchMod.cachedFileState(dir, pin).state).toBe('ok')
  })

  it('keeps the sensevoice + sherpa pins well-formed and stable', () => {
    const shaRe = /^[0-9a-f]{64}$/
    for (const file of fetchMod.SENSEVOICE_FILES) {
      expect(file.sha256).toMatch(shaRe)
      expect(file.bytes).toBeGreaterThan(0)
    }
    expect(fetchMod.SENSEVOICE_FILES.map((file) => file.name)).toEqual([
      'model.int8.onnx',
      'tokens.txt',
      'MODEL_LICENSE.md',
      'silero_vad.onnx',
      'SILERO_VAD_LICENSE.md',
    ])
    expect(fetchMod.SENSEVOICE_FILES.map((file) => file.remoteName ?? null)).toEqual([
      null,
      null,
      null,
      'silero_vad_v5.onnx',
      'LICENSE',
    ])
    expect(fetchMod.SHERPA_ARCHIVES.map((archive) => archive.name)).toEqual([
      'sherpa-onnx-v2.0.4-osx-arm64-static-lib.tar.bz2',
      'sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-lib.tar.bz2',
    ])
    for (const archive of fetchMod.SHERPA_ARCHIVES) {
      expect(archive.sha256).toMatch(shaRe)
      expect(archive.bytes).toBeGreaterThan(0)
    }
    expect(fetchMod.WINDOWS_VOICE_DLLS.map((file) => file.name)).toEqual([
      'onnxruntime.dll',
      'sherpa-onnx-c-api.dll',
      'onnxruntime_providers_shared.dll',
    ])
    expect(fetchMod.WINDOWS_VOICE_DLLS.map((file) => file.name)).not.toContain(
      'sherpa-onnx-cxx-api.dll'
    )
  })

  it('resolves upstream remoteName in the pinned URL and caches under the local name', async () => {
    const byName = new Map(fetchMod.SENSEVOICE_FILES.map((file) => [file.name, file]))
    expect(fetchMod.voiceFileUrl(byName.get('silero_vad.onnx')!)).toBe(
      'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad_v5.onnx'
    )
    expect(fetchMod.voiceFileUrl(byName.get('SILERO_VAD_LICENSE.md')!)).toBe(
      'https://huggingface.co/onnx-community/silero-vad/resolve/e71cae966052b992a7eca6b17738916ce0eca4ec/LICENSE'
    )
    expect(fetchMod.voiceFileUrl(byName.get('tokens.txt')!)).toBe(
      'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/tokens.txt'
    )

    const dir = makeTempDir()
    const file: SenseVoiceFile = {
      name: 'silero_vad.onnx',
      remoteName: 'silero_vad_v5.onnx',
      from: 'vad',
      bytes: 4,
      sha256: createHash('sha256').update('test').digest('hex'),
    }
    const fetchMock = vi.fn(async (_input: string | URL | Request) => new Response('test'))
    const urlOf = (entry: PinnedFile) => fetchMod.voiceFileUrl({ ...file, ...entry })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const downloaded = await fetchMod.ensurePinnedFiles([file], dir, urlOf, {
        checkOnly: false,
      })
      expect(downloaded).toEqual([{ file: 'silero_vad.onnx', state: 'downloaded' }])
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0]![0])).toBe(
        'https://huggingface.co/csukuangfj/vad/resolve/fba88cd2e921609e7675c3aaf51e0b9b295da4bc/silero_vad_v5.onnx'
      )
      expect(readFileSync(join(dir, 'silero_vad.onnx'), 'utf8')).toBe('test')
      expect(existsSync(join(dir, 'silero_vad_v5.onnx'))).toBe(false)
      expect(existsSync(join(dir, 'silero_vad.onnx.partial'))).toBe(false)

      const cached = await fetchMod.ensurePinnedFiles([file], dir, urlOf, {
        checkOnly: false,
      })
      expect(cached).toEqual([{ file: 'silero_vad.onnx', state: 'cached' }])
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('scopes archives to the host target by default and to all with --all', () => {
    const host = fetchMod.archivesForTargets(false)
    const all = fetchMod.archivesForTargets(true)
    expect(all.length).toBe(2)
    expect(host.length).toBeLessThanOrEqual(1)
    for (const archive of host) {
      expect(archive.target).toBe(`${process.platform}-${process.arch}`)
    }
  })

  it('--check reports missing without touching the network', () => {
    // The script resolves .voice-model from its own location, so a copy in a scratch
    // tree sees an empty cache deterministically.
    const dir = makeTempDir()
    mkdirSync(join(dir, 'scripts'))
    // realpathSync: macOS temp dirs are symlinked (/var -> /private/var), and the script's
    // isMainModule compares import.meta.url (resolved) against argv[1] verbatim.
    copyFileSync(
      join(REPO_ROOT, 'scripts', 'fetch-voice-model.mjs'),
      join(dir, 'scripts', 'fetch-voice-model.mjs')
    )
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
    expect(stdout).toContain('Voice artifact cache incomplete')
  })
})

describe('package size cap', () => {
  it('passes at exactly the cap and under it', () => {
    expect(pkgMod.PACKAGE_SIZE_CAP_BYTES).toBe(300_000_000)
    expect(() => pkgMod.assertPackageSizeWithinCap(300_000_000, 'pkg.dmg')).not.toThrow()
    expect(() => pkgMod.assertPackageSizeWithinCap(1, 'pkg.dmg')).not.toThrow()
  })

  it('fails one byte over the cap with exact numbers in the message', () => {
    expect(() => pkgMod.assertPackageSizeWithinCap(300_000_001, 'pkg.dmg')).toThrow(
      'pkg.dmg is 300000001 bytes, exceeding the 300000000-byte package cap by 1 bytes'
    )
  })

  it('keeps the 0.10.0 DMG baseline plus Silero VAD v5 within the 300 MB cap', () => {
    const addedBytes = fetchMod.SENSEVOICE_FILES.filter(
      (file) => file.name === 'silero_vad.onnx' || file.name === 'SILERO_VAD_LICENSE.md'
    ).reduce((sum, file) => sum + file.bytes, 0)
    const projectedDmgBytes = 231_438_531 + addedBytes
    expect(addedBytes).toBe(2_314_176)
    expect(() => pkgMod.assertPackageSizeWithinCap(projectedDmgBytes, 'dmg')).not.toThrow()
    expect(pkgMod.PACKAGE_SIZE_CAP_BYTES - projectedDmgBytes).toBeGreaterThan(65_000_000)
  })
})

describe('voice packaging wiring', () => {
  const voiceResources = [
    'runtime/voice/sensevoice/model.int8.onnx',
    'runtime/voice/sensevoice/tokens.txt',
    'runtime/voice/sensevoice/silero_vad.onnx',
    'runtime/voice/sensevoice/MODEL_LICENSE.md',
    'runtime/voice/sensevoice/SILERO_VAD_LICENSE.md',
  ]

  it.each([
    'darwin',
    'win32',
  ] as const)('adds all five voice resources on %s only when voice is staged', (platform) => {
    const plain = pkgMod.requiredAppResources(platform)
    const voiced = pkgMod.requiredAppResources(platform, { voice: true })
    for (const rel of voiceResources) expect(plain).not.toContain(rel)
    expect(voiced).toEqual(expect.arrayContaining(voiceResources))
    expect(voiced.length).toBe(plain.length + 5)
  })

  it('maps staged voice DLLs beside the exe on Windows via an extra config layer', () => {
    const base = {
      channel: 'stable',
      bundles: 'nsis',
      version: '0.10.0',
      platform: 'win32' as NodeJS.Platform,
    }
    const without = pkgMod.buildTauriArgs(base)
    const withDlls = pkgMod.buildTauriArgs({ ...base, voiceDlls: true })
    expect(without.length).toBeLessThan(withDlls.length)
    const inline = withDlls.filter((arg) => arg.includes('voice-dlls'))
    expect(inline.length).toBe(1)
    const layer = JSON.parse(inline[0]!) as { bundle: { resources: Record<string, string> } }
    expect(layer.bundle.resources).toEqual({
      '../.tauri-staging/voice-dlls/onnxruntime.dll': 'onnxruntime.dll',
      '../.tauri-staging/voice-dlls/sherpa-onnx-c-api.dll': 'sherpa-onnx-c-api.dll',
      '../.tauri-staging/voice-dlls/onnxruntime_providers_shared.dll':
        'onnxruntime_providers_shared.dll',
    })
    const darwin = pkgMod.buildTauriArgs({
      channel: 'stable',
      bundles: 'dmg',
      version: '0.10.0',
      platform: 'darwin',
      voiceDlls: true,
    })
    expect(darwin.some((arg) => arg.includes('voice-dlls'))).toBe(false)
  })
})
