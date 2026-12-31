import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildSyntheticPe } from '../fixtures/synthetic-pe.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const importScript = async <T>(rel: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, rel)).href)) as T

interface CrtPolicy {
  enabled: boolean
  target: string | null
  host: string | null
  reason: string
}

interface CrtMod {
  CRT_STATIC_FLAGS: readonly string[]
  WINDOWS_MSVCRT_DISABLED_OVERLAY: unknown
  isWindowsMsvcTriple: (t: string) => boolean
  isWindowsGnuTriple: (t: string) => boolean
  parseRustcHostTriple: (v: string) => string
  resolveWindowsCrtPolicy: (o?: {
    platform?: NodeJS.Platform
    targetTriple?: string
    env?: Record<string, string>
    rustcHost?: string
    detectHost?: () => string
  }) => CrtPolicy
  buildEncodedRustflags: (o: {
    existingEncoded?: string | string[]
    remapFlags?: string[]
    injectCrtStatic?: boolean
  }) => string[]
  stripCrtStaticDirectives: (flags: string[]) => string[]
}

interface PkgMod {
  buildTauriArgs: (o: {
    channel: string
    bundles?: string
    version: string
    platform?: NodeJS.Platform
    crtPolicy?: CrtPolicy | null
  }) => string[]
  buildChildEnv: (o: {
    channel: string
    sha: string
    baseEnv: Record<string, string>
    remapFlags: string[]
    platform?: NodeJS.Platform
    targetTriple?: string
    rustcHost?: string
    crtPolicy?: CrtPolicy | null
  }) => Record<string, string | undefined>
}

interface VerifierMod {
  verifyWindowsReleaseBinaries: (o: { releaseDir: string; crtStatic?: boolean }) => { ok: boolean }
}

const [crt, pkg, verifier] = await Promise.all([
  importScript<CrtMod>('scripts/windows-msvc-crt.mjs'),
  importScript<PkgMod>('scripts/package-tauri.mjs'),
  importScript<VerifierMod>('scripts/verify-windows-pe.mjs'),
])

const REMAPS = ['--remap-path-prefix=/cargo=/cargo', '--remap-path-prefix=/repo=/agent-studio']
const PINNED = ['-C', 'target-feature=+crt-static']
const MSVC_VV =
  'rustc 1.99.1\nbinary: rustc\ncommit-hash: x\nhost: x86_64-pc-windows-msvc\nrelease: 1.99.1\n'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const neverDetect = () => {
  throw new Error('must not probe rustc outside Windows hosts without an explicit target')
}
const encoded = (s: Record<string, string | undefined>) =>
  (s.CARGO_ENCODED_RUSTFLAGS ?? '').split('\x1f').filter(Boolean)

describe('Windows MSVC CRT policy resolution (target-gated)', () => {
  it('enables static CRT only for Windows MSVC targets and parses rustc -vV host triples', () => {
    expect(crt.parseRustcHostTriple(MSVC_VV)).toBe('x86_64-pc-windows-msvc')
    expect(crt.isWindowsMsvcTriple('x86_64-pc-windows-msvc')).toBe(true)
    expect(crt.isWindowsMsvcTriple('aarch64-pc-windows-msvc')).toBe(true)
    expect(crt.isWindowsMsvcTriple('x86_64-pc-windows-gnu')).toBe(false)
    expect(crt.isWindowsGnuTriple('x86_64-pc-windows-gnullvm')).toBe(true)

    for (const platform of ['darwin', 'linux'] as const) {
      const policy = crt.resolveWindowsCrtPolicy({ platform, env: {}, detectHost: neverDetect })
      expect(policy).toMatchObject({ enabled: false, target: null })
    }
    const hostPolicy = crt.resolveWindowsCrtPolicy({
      platform: 'win32',
      rustcHost: 'x86_64-pc-windows-msvc',
      detectHost: neverDetect,
    })
    expect(hostPolicy).toMatchObject({ enabled: true, target: 'x86_64-pc-windows-msvc' })
    expect(
      crt.resolveWindowsCrtPolicy({
        platform: 'win32',
        env: {},
        detectHost: () => 'x86_64-pc-windows-msvc',
      }).enabled
    ).toBe(true)
    expect(
      crt.resolveWindowsCrtPolicy({
        platform: 'darwin',
        targetTriple: 'aarch64-pc-windows-msvc',
        env: {},
        detectHost: neverDetect,
      })
    ).toMatchObject({ enabled: true, reason: 'windows_msvc_target' })
    expect(
      crt.resolveWindowsCrtPolicy({
        platform: 'darwin',
        env: { CARGO_BUILD_TARGET: 'x86_64-pc-windows-msvc' },
        detectHost: neverDetect,
      }).enabled
    ).toBe(true)
  })

  it('never injects for Windows GNU / Linux / other targets, and refuses GNU on Windows packaging', () => {
    for (const gnu of ['x86_64-pc-windows-gnu', 'x86_64-pc-windows-gnullvm']) {
      expect(() =>
        crt.resolveWindowsCrtPolicy({
          platform: 'win32',
          rustcHost: gnu,
          env: {},
          detectHost: neverDetect,
        })
      ).toThrow(/Windows GNU target .* unsupported/)
      expect(() =>
        crt.resolveWindowsCrtPolicy({
          platform: 'win32',
          env: { CARGO_BUILD_TARGET: gnu },
          rustcHost: 'x86_64-pc-windows-msvc',
        })
      ).toThrow(/unsupported/)
      expect(
        crt.resolveWindowsCrtPolicy({
          platform: 'darwin',
          env: { CARGO_BUILD_TARGET: gnu },
          detectHost: neverDetect,
        })
      ).toMatchObject({ enabled: false, reason: 'windows_gnu_ignored' })
    }
    expect(
      crt.resolveWindowsCrtPolicy({
        platform: 'win32',
        env: { CARGO_BUILD_TARGET: 'x86_64-unknown-linux-gnu' },
        rustcHost: 'x86_64-pc-windows-msvc',
      }).enabled
    ).toBe(false)
    expect(() =>
      crt.resolveWindowsCrtPolicy({ platform: 'win32', rustcHost: '', env: {} })
    ).toThrow(/MSVC toolchain/)
  })
})

describe('encoded rustflags precedence, dedup and conflict refusal', () => {
  it('keeps disabled output identical to legacy merging and appends the pinned flag last when enabled', () => {
    expect(
      crt.buildEncodedRustflags({
        existingEncoded: '--cfg\x1fexisting\x1f\x1f--cfg',
        remapFlags: REMAPS,
        injectCrtStatic: false,
      })
    ).toEqual(['--cfg', 'existing', '--cfg', ...REMAPS])
    expect(
      crt.buildEncodedRustflags({
        existingEncoded: ['--cfg', 'existing'],
        remapFlags: REMAPS,
        injectCrtStatic: true,
      })
    ).toEqual(['--cfg', 'existing', ...REMAPS, ...PINNED])
  })

  it('deduplicates explicit crt-static enables across rustc flag forms while keeping sibling features', () => {
    const cases: Array<[string[], string[]]> = [
      [['-Ctarget-feature=+crt-static'], []],
      [['-C', 'target-feature=+crt-static'], []],
      [['-C', 'target-feature=crt-static'], []],
      [['--target-feature=+crt-static'], []],
      [['--target-feature', '+crt-static,+avx2'], ['--target-feature=+avx2']],
      [
        ['-C', 'target-feature=+crt-static,+avx2,-bmi1'],
        ['-C', 'target-feature=+avx2,-bmi1'],
      ],
      [['-Ctarget-feature=+crt-static,+crt-static'], []],
      [
        ['-C', 'opt-level=2', '-C', 'target-feature=+crt-static'],
        ['-C', 'opt-level=2'],
      ],
    ]
    for (const [input, expected] of cases) {
      expect(crt.stripCrtStaticDirectives(input), input.join(' ')).toEqual(expected)
      expect(
        crt.buildEncodedRustflags({
          existingEncoded: input,
          remapFlags: REMAPS,
          injectCrtStatic: true,
        })
      ).toEqual([...expected, ...REMAPS, ...PINNED])
    }
  })

  it('refuses conflicting -crt-static flags in any form and leaves unrelated mentions untouched', () => {
    for (const conflicting of [
      ['-Ctarget-feature=-crt-static'],
      ['-C', 'target-feature=-crt-static'],
      ['--target-feature=-crt-static'],
      ['--target-feature', '+avx,-crt-static'],
      ['-C', 'target-feature=+crt-static,-crt-static'],
    ]) {
      expect(() => crt.stripCrtStaticDirectives(conflicting)).toThrow(/Conflicting target-feature/)
    }
    const unrelated = [
      '--cfg',
      'my_flag="crt-static"',
      '--remap-path-prefix=/crt-static-src=/src',
      '-C',
      'cfg=crt-static',
      '-Ctarget-cpu=native',
      '+crt-static-not-a-directive',
    ]
    expect(crt.stripCrtStaticDirectives(unrelated)).toEqual(unrelated)
  })
})

describe('packaging wiring (Windows-only) and verification coupling', () => {
  const buildFor = (platform: NodeJS.Platform, extraBaseEnv: Record<string, string> = {}) =>
    pkg.buildChildEnv({
      channel: 'beta',
      sha: 'abcdef123456',
      baseEnv: {
        PATH: '/bin',
        RUSTFLAGS: '-C debuginfo=2',
        STATIC_VCRUNTIME: 'true',
        CARGO_ENCODED_RUSTFLAGS: '--cfg\x1fexisting',
        ...extraBaseEnv,
      },
      remapFlags: REMAPS,
      platform,
      rustcHost: 'x86_64-pc-windows-msvc',
    })

  it('Windows MSVC: appends pinned CRT flags last and drops RUSTFLAGS + deprecated STATIC_VCRUNTIME', () => {
    const env = buildFor('win32')
    expect(env.RUSTFLAGS).toBeUndefined()
    expect(env.STATIC_VCRUNTIME).toBeUndefined()
    expect(encoded(env)).toEqual(['--cfg', 'existing', ...REMAPS, ...PINNED])
    expect(env.AGENT_STUDIO_BUILD_SHA).toBe('abcdef1')
    expect(() =>
      buildFor('win32', { CARGO_ENCODED_RUSTFLAGS: '-C\x1ftarget-feature=-crt-static' })
    ).toThrow(/Conflicting target-feature/)
  })

  it('macOS/Linux: env and args remain byte-identical (STATIC_VCRUNTIME untouched, no CRT flags/overlay)', () => {
    expect(
      crt.resolveWindowsCrtPolicy({
        platform: 'darwin',
        rustcHost: 'x86_64-pc-windows-msvc',
        env: {},
      })
    ).toMatchObject({ enabled: false, target: null, host: null })
    for (const platform of ['darwin', 'linux'] as const) {
      const env = buildFor(platform)
      expect(env.RUSTFLAGS).toBeUndefined()
      expect(env.STATIC_VCRUNTIME).toBe('true')
      expect(encoded(env)).toEqual(['--cfg', 'existing', ...REMAPS])
      expect(
        pkg.buildTauriArgs({
          channel: 'beta',
          bundles: 'dmg',
          version: '0.10.6-beta.abcdef1',
          platform,
        })
      ).toEqual([
        'tauri',
        'build',
        '--ci',
        '--bundles',
        platform === 'darwin' ? 'app' : 'dmg',
        '--config',
        'src-tauri/tauri.bundle.conf.json',
        '--config',
        'src-tauri/tauri.beta.conf.json',
        '--config',
        JSON.stringify({ version: '0.10.6-beta.abcdef1' }),
      ])
    }
  })

  it('appends the metabuild-disabling overlay only for Windows MSVC (after beta overlays) and couples PE checks to it', () => {
    const msvc = crt.resolveWindowsCrtPolicy({
      platform: 'win32',
      rustcHost: 'x86_64-pc-windows-msvc',
    })
    expect(() =>
      crt.resolveWindowsCrtPolicy({
        platform: 'win32',
        env: { CARGO_BUILD_TARGET: 'x86_64-pc-windows-gnu' },
      })
    ).toThrow(/Windows GNU target/)
    const args = pkg.buildTauriArgs({
      channel: 'beta',
      bundles: 'nsis',
      version: '0.10.6-beta.abcdef1',
      platform: 'win32',
      crtPolicy: msvc,
    })
    expect(args.slice(-2)).toEqual([
      '--config',
      JSON.stringify(crt.WINDOWS_MSVCRT_DISABLED_OVERLAY),
    ])
    expect(args[args.length - 3]).toBe(JSON.stringify({ version: '0.10.6-beta.abcdef1' }))
    expect(args.indexOf('src-tauri/tauri.beta.conf.json')).toBeLessThan(args.length - 2)
    const bare = pkg.buildTauriArgs({
      channel: 'stable',
      bundles: 'dmg',
      version: '1.0.0',
      platform: 'darwin',
    })
    expect(bare).not.toContain(JSON.stringify(crt.WINDOWS_MSVCRT_DISABLED_OVERLAY))

    const dir = mkdtempSync(join(tmpdir(), 'studio-crt-pe-'))
    dirs.push(dir)
    const exe = join(dir, 'agent-studio.exe')
    writeFileSync(
      exe,
      buildSyntheticPe({ imports: [{ name: 'ucrtbase.dll', entries: [{ symbol: 'memcpy' }] }] })
    )
    expect(() =>
      verifier.verifyWindowsReleaseBinaries({ releaseDir: dir, crtStatic: msvc.enabled })
    ).toThrow(/static_crt_dynamic_ucrt/)
    writeFileSync(
      exe,
      buildSyntheticPe({ imports: [{ name: 'KERNEL32.dll', entries: [{ symbol: 'Sleep' }] }] })
    )
    expect(
      verifier.verifyWindowsReleaseBinaries({ releaseDir: dir, crtStatic: msvc.enabled }).ok
    ).toBe(true)
  })
})
