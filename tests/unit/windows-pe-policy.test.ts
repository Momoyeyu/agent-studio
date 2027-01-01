import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSyntheticPe } from '../fixtures/synthetic-pe.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const VERIFY_CLI = join(REPO_ROOT, 'scripts', 'verify-windows-pe.mjs')
const importScript = async <T>(rel: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, rel)).href)) as T

interface ParsedEntry {
  name: string
  normalized: string
  symbolCount: number
  ordinalCount: number
}

interface PolicyMod {
  DEFAULT_WINDOWS_PE_POLICY: { crtStatic: boolean; webview2LoaderAllowed: boolean }
  WINDOWS_SYSTEM_DLL_ALLOWLIST: Record<string, string>
  normalizeDllName: (name: string) => string
  evaluateWindowsPePolicy: (
    parsed: { imports: ParsedEntry[] },
    opts?: { crtStatic?: boolean; webview2LoaderAllowed?: boolean }
  ) => {
    ok: boolean
    dlls: Array<{ name: string; rule: string; allowed: boolean }>
    violations: Array<{ dll: string; rule: string }>
  }
  assertWindowsPeImports: (buf: Buffer, opts?: { label?: string; crtStatic?: boolean }) => unknown
}

interface PeMod {
  parsePeImports: (buf: Buffer, opts?: { label?: string }) => { imports: ParsedEntry[] }
}

interface VerifierMod {
  verifyWindowsReleaseBinaries: (opts: {
    releaseDir: string
    stagingRuntimeDir?: string
    crtStatic?: boolean
    webview2LoaderAllowed?: boolean
  }) => { verified: Array<{ file: string; dlls: unknown[] }>; excludedPrebuiltInputs: unknown[] }
  EXCLUDED_PREBUILT_INPUTS: Array<{ name: string; reason: string }>
}

interface PkgMod {
  FORBIDDEN_BINARY_NEEDLES: string[]
  findForbiddenBinaryStrings: (buf: Buffer) => string[]
  buildTauriArgs: (o: {
    channel: string
    bundles?: string
    version: string
    platform?: NodeJS.Platform
  }) => string[]
  buildChildEnv: (o: {
    channel: string
    sha: string
    baseEnv: Record<string, string>
    remapFlags: string[]
    platform?: NodeJS.Platform
  }) => Record<string, string | undefined>
}

const [pe, policy, verifier, pkg] = await Promise.all([
  importScript<PeMod>('scripts/pe-imports.mjs'),
  importScript<PolicyMod>('scripts/windows-pe-policy.mjs'),
  importScript<VerifierMod>('scripts/verify-windows-pe.mjs'),
  importScript<PkgMod>('scripts/package-tauri.mjs'),
])

const peFor = (dlls: string[]) =>
  buildSyntheticPe({
    imports: dlls.map((name) => ({ name, entries: [{ symbol: 'SampleFn' }] })),
  })
const verdictFor = (
  dlls: string[],
  opts: { crtStatic?: boolean; webview2LoaderAllowed?: boolean } = {}
) => policy.evaluateWindowsPePolicy(pe.parsePeImports(peFor(dlls)), opts)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-win-pe-'))
  dirs.push(dir)
  return dir
}

describe('Windows PE import policy', () => {
  it('allows in-box system/ORT/API-set DLLs (case-insensitive) and rejects unknown, voice, provider and GPU DLLs', () => {
    const allowed = [
      'KERNEL32.dll',
      'KernelBase.dll',
      'advapi32.dll',
      'ole32.dll',
      'oleaut32.dll',
      'ComBase.dll',
      'MMDevAPI.dll',
      'USER32.dll',
      'd3d12.dll',
      'dxgi.dll',
      'dbghelp.dll',
      'setupapi.dll',
      'PathCch.dll',
      'WS2_32.dll',
      'bcrypt.dll',
      'rpcrt4.dll',
      'avrt.dll',
      'api-ms-win-core-file-l1-1-0.dll',
      'ext-ms-win-ntuser-draw-l1-1-0.dll',
    ]
    const good = verdictFor(allowed)
    expect(good.ok).toBe(true)
    expect(good.violations).toEqual([])

    const denied = verdictFor([
      'sherpa-onnx-c-api.dll',
      'libsherpa-onnx-core.dll',
      'onnxruntime.dll',
      'onnxruntime_providers_shared.dll',
      'onnxruntime_providers_cuda.dll',
      'DirectML.dll',
      'kissfft-float.dll',
      'mystery-helper.dll',
      'C:\\evil\\kernel32.dll',
      'winspool.drv',
      'not-a-dll',
    ])
    expect(denied.ok).toBe(false)
    expect(denied.violations.map((v) => [v.dll, v.rule])).toEqual([
      ['sherpa-onnx-c-api.dll', 'voice_sherpa'],
      ['libsherpa-onnx-core.dll', 'voice_sherpa'],
      ['onnxruntime.dll', 'voice_onnxruntime'],
      ['onnxruntime_providers_shared.dll', 'voice_onnxruntime'],
      ['onnxruntime_providers_cuda.dll', 'voice_onnxruntime'],
      ['DirectML.dll', 'voice_gpu_provider'],
      ['kissfft-float.dll', 'voice_support_lib'],
      ['mystery-helper.dll', 'not_allowlisted'],
      ['C:\\evil\\kernel32.dll', 'path_qualified_import'],
      ['winspool.drv', 'non_dll_import'],
      ['not-a-dll', 'non_dll_import'],
    ])
    expect(policy.normalizeDllName('  Foo\\Bar.DLL ')).toBe('bar.dll')
    expect(() =>
      policy.assertWindowsPeImports(peFor(['onnxruntime.dll']), { label: 'app.exe' })
    ).toThrow(/PE import policy failed for app\.exe: onnxruntime\.dll/)
    expect(() => policy.assertWindowsPeImports(Buffer.from('nope'), { label: 'bad.exe' })).toThrow(
      /PeParseError|bad_dos_header/
    )
  })

  it('enforces CRT mode explicitly: static rejects dynamic CRT/UCRT; dynamic allows only in-box UCRT, never VC++ redists', () => {
    const crtDlls = [
      'VCRUNTIME140.dll',
      'vcruntime140_1.dll',
      'MSVCP140.dll',
      'msvcrt.dll',
      'msvcr120.dll',
      'vcruntime140d.dll',
      'ucrtbase.dll',
      'api-ms-win-crt-stdio-l1-1-0.dll',
    ]
    expect(verdictFor(crtDlls).violations.map((v) => v.rule)).toEqual([
      'static_crt_dynamic_runtime',
      'static_crt_dynamic_runtime',
      'static_crt_dynamic_runtime',
      'static_crt_dynamic_runtime',
      'static_crt_dynamic_runtime',
      'static_crt_dynamic_runtime',
      'static_crt_dynamic_ucrt',
      'static_crt_dynamic_ucrt',
    ])
    const dynamic = verdictFor(crtDlls, { crtStatic: false })
    expect(dynamic.violations).toHaveLength(6)
    expect(dynamic.violations.every((v) => v.rule === 'vcredist_import')).toBe(true)
    expect(
      verdictFor(['ucrtbase.dll', 'api-ms-win-crt-heap-l1-1-0.dll'], { crtStatic: false }).ok
    ).toBe(true)
    expect(verdictFor(['onnxruntime.dll'], { crtStatic: false }).ok).toBe(false)
    expect(policy.DEFAULT_WINDOWS_PE_POLICY).toEqual({
      crtStatic: true,
      webview2LoaderAllowed: false,
    })
  })

  it('blocks the WebView2 loader DLL by default (MSVC links it statically) and allows it only when opted in', () => {
    const denied = verdictFor(['WebView2Loader.dll'])
    expect(denied.violations[0]?.rule).toBe('webview2_loader_forbidden_msvc')
    expect(verdictFor(['WebView2Loader.dll'], { webview2LoaderAllowed: true }).ok).toBe(true)
  })
})

describe('Windows release verification wiring & CLI', () => {
  it('verifies release exe + staged runtime strictly while excluding prebuilt Node/ConPTY inputs', () => {
    const dir = tempDir()
    const release = join(dir, 'release')
    const staged = join(dir, 'staging', 'runtime')
    mkdirSync(release, { recursive: true })
    const nodePtyPrebuilds = join(
      staged,
      'node_modules',
      '@lydell',
      'node-pty-win32-x64',
      'prebuilds',
      'win32-x64',
      'conpty'
    )
    mkdirSync(join(staged, 'node', 'bin'), { recursive: true })
    mkdirSync(nodePtyPrebuilds, { recursive: true })
    writeFileSync(
      join(release, 'agent-studio.exe'),
      peFor(['kernel32.dll', 'ole32.dll', 'd3d12.dll', 'dbghelp.dll'])
    )
    writeFileSync(
      join(staged, 'node', 'bin', 'node.exe'),
      peFor(['vcruntime140.dll', 'ucrtbase.dll'])
    )
    writeFileSync(join(nodePtyPrebuilds, 'conpty.dll'), peFor(['kernel32.dll']))
    writeFileSync(join(nodePtyPrebuilds, 'OpenConsole.exe'), peFor(['vcruntime140.dll']))

    const ok = verifier.verifyWindowsReleaseBinaries({
      releaseDir: release,
      stagingRuntimeDir: staged,
      crtStatic: true,
    })
    expect(ok.verified.map((v) => v.file)).toEqual([join(release, 'agent-studio.exe')])
    expect(ok.excludedPrebuiltInputs.length).toBeGreaterThanOrEqual(3)

    writeFileSync(join(release, 'onnxruntime_providers_shared.dll'), peFor(['kernel32.dll']))
    expect(() =>
      verifier.verifyWindowsReleaseBinaries({ releaseDir: release, crtStatic: true })
    ).toThrow(/Forbidden voice\/runtime DLLs beside agent-studio\.exe/)
    rmSync(join(release, 'onnxruntime_providers_shared.dll'))

    writeFileSync(join(release, 'WebView2Loader.dll'), peFor(['kernel32.dll', 'ole32.dll']))
    expect(() =>
      verifier.verifyWindowsReleaseBinaries({ releaseDir: release, crtStatic: true })
    ).toThrow(/must not ship beside agent-studio\.exe/)
    expect(
      verifier.verifyWindowsReleaseBinaries({
        releaseDir: release,
        crtStatic: true,
        webview2LoaderAllowed: true,
      }).verified
    ).toHaveLength(2)
    rmSync(join(release, 'WebView2Loader.dll'))

    const stagedDll = join(staged, 'voice', 'sherpa-onnx-c-api.dll')
    mkdirSync(join(staged, 'voice'), { recursive: true })
    writeFileSync(stagedDll, peFor(['kernel32.dll']))
    expect(() =>
      verifier.verifyWindowsReleaseBinaries({ releaseDir: release, stagingRuntimeDir: staged })
    ).toThrow(/Forbidden voice\/runtime DLLs staged under runtime/)
    rmSync(stagedDll)

    writeFileSync(join(release, 'agent-studio.exe'), peFor(['kernel32.dll', 'onnxruntime.dll']))
    expect(() => verifier.verifyWindowsReleaseBinaries({ releaseDir: release })).toThrow(
      /PE import policy failed/
    )
    expect(() =>
      verifier.verifyWindowsReleaseBinaries({ releaseDir: join(dir, 'missing') })
    ).toThrow(/missing/)
  })

  it('exposes a read-only check/dump CLI with pass/fail/usage exit codes on any OS', () => {
    const dir = tempDir()
    const good = join(dir, 'good.exe')
    const withUcrt = join(dir, 'ucrt.exe')
    const withVoiceDll = join(dir, 'bad.dll')
    const corrupt = join(dir, 'corrupt.exe')
    writeFileSync(good, peFor(['KERNEL32.dll', 'api-ms-win-core-heap-l1-1-0.dll']))
    writeFileSync(withUcrt, peFor(['ucrtbase.dll']))
    writeFileSync(withVoiceDll, peFor(['sherpa-onnx-c-api.dll']))
    writeFileSync(corrupt, buildSyntheticPe({ peSig: 'PX\0\0' }))

    const run = (args: string[]) => {
      const res = spawnSync(process.execPath, [VERIFY_CLI, ...args], { encoding: 'utf8' })
      return { code: res.status, stdout: res.stdout, stderr: res.stderr }
    }
    expect(run(['--help']).code).toBe(0)
    expect(run([]).code).toBe(2)
    expect(run(['--nope', good]).code).toBe(2)

    const ok = run(['--json', good])
    expect(ok.code).toBe(0)
    expect(JSON.parse(ok.stdout)).toMatchObject({
      ok: true,
      policy: { crtStatic: true },
      files: [{ imports: [{ normalized: 'kernel32.dll' }, {}] }],
    })
    expect(run([withUcrt]).code).toBe(1)
    expect(run(['--dynamic-crt', withUcrt]).code).toBe(0)
    const bad = run(['--json', withVoiceDll])
    expect(bad.code).toBe(1)
    expect(JSON.parse(bad.stdout).error).toMatch(/voice_sherpa/)
    const badPe = run(['--json', corrupt])
    expect(badPe.code).toBe(1)
    expect(JSON.parse(badPe.stdout).parseCode).toBe('bad_pe_signature')
  })

  it('keeps packaging defaults, needle scan and macOS/Linux behavior intact', () => {
    const meta = JSON.parse(
      execFileSync('node', ['-p', "JSON.stringify(require('./package.json').dependencies)"], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      })
    ) as Record<string, string>
    expect(Object.keys(meta).sort()).toEqual([
      '@lydell/node-pty',
      '@xterm/addon-serialize',
      '@xterm/headless',
      'ws',
    ])
    expect(pkg.findForbiddenBinaryStrings(peFor(['onnxruntime.dll']))).toEqual(['onnxruntime.dll'])
    for (const platform of ['darwin', 'linux'] as const) {
      expect(
        pkg.buildTauriArgs({ channel: 'stable', bundles: 'dmg', version: '1.0.0', platform })
      ).toEqual([
        'tauri',
        'build',
        '--ci',
        '--bundles',
        platform === 'darwin' ? 'app' : 'dmg',
        '--config',
        'src-tauri/tauri.bundle.conf.json',
      ])
    }
    expect(
      pkg.buildChildEnv({
        channel: 'stable',
        sha: 'abcdef123456',
        baseEnv: { PATH: '/bin', RUSTFLAGS: '-C debuginfo=2' },
        remapFlags: ['--remap-path-prefix=/a=/b'],
        platform: 'darwin',
      })
    ).toEqual({
      PATH: '/bin',
      CI: '1',
      AGENT_STUDIO_CHANNEL: 'stable',
      AGENT_STUDIO_BUILD_SHA: 'abcdef123456',
      CARGO_ENCODED_RUSTFLAGS: '--remap-path-prefix=/a=/b',
    })
    expect(pkg.FORBIDDEN_BINARY_NEEDLES).toContain('sherpa-onnx-c-api.dll')
  })
})
