import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const TEST_SHA = 'abc1234def56'

interface TargetInfo {
  platform: string
  arch: string
  id: string
}

interface StageSummary {
  channel: string
  target: string
  files: number
  bytes: number
  nodeBundled: boolean
  nodeVersion: string | null
  voiceStaged: boolean
}

interface PackageTauriModule {
  parseArgs: (
    argv: string[],
    platform?: NodeJS.Platform
  ) => {
    channel: 'stable' | 'beta'
    bundles: 'dmg' | 'app' | 'nsis'
    outDir: string
    dryRun: boolean
    noNode: boolean
  }
  resolveVersion: (channel: string, pkgVersion: string, sha: string) => string
  assertSafeOutputDir: (outDir: string) => string
  buildTauriArgs: (input: {
    channel: string
    bundles?: string
    version: string
    platform?: NodeJS.Platform
    crtPolicy?: { enabled: boolean; target: string | null } | null
  }) => string[]
  buildChildEnv: (input: {
    channel: string
    sha: string
    noNode?: boolean
    baseEnv?: NodeJS.ProcessEnv
    remapFlags?: string[] | null
    platform?: NodeJS.Platform
    targetTriple?: string
    rustcHost?: string
    crtPolicy?: { enabled: boolean; target: string | null } | null
  }) => Record<string, string | undefined>
  buildRemapRustflags: (input?: {
    repoRoot?: string
    env?: NodeJS.ProcessEnv
    rustcSysroot?: string
  }) => string[]
  findForbiddenBinaryStrings: (buffer: Buffer, needles?: string[]) => string[]
  requiredAppResources: (platform?: NodeJS.Platform, opts?: { requireNode?: boolean }) => string[]
  FORBIDDEN_BINARY_NEEDLES: string[]
  artifactFileName: (channel: string, version: string) => string
  windowsArtifactNames: (channel: string, version: string) => Record<string, string>
}

interface StageRuntimeModule {
  resolveChannel: (env?: NodeJS.ProcessEnv) => 'beta' | 'stable'
  resolveTarget: (env?: NodeJS.ProcessEnv) => TargetInfo
  shouldBundleNode: (options: { noNode: boolean }, env?: NodeJS.ProcessEnv) => boolean
  isExcludedPackageEntry: (relPath: string, isDirectory: boolean) => boolean
  requiredRuntimePaths: (channel: string, target: TargetInfo) => string[]
  stageRuntime: (options: {
    repoRoot: string
    channel?: string
    target?: TargetInfo
    bundleNode?: boolean
    checkOnly?: boolean
    env?: NodeJS.ProcessEnv
    voiceFiles?: Array<{ name: string; bytes: number; sha256: string }>
  }) => StageSummary
}

const importScript = async <T>(relPath: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, relPath)).href)) as T

const readJson = (relPath: string) =>
  JSON.parse(readFileSync(join(REPO_ROOT, relPath), 'utf8')) as Record<string, unknown>

const writeFile = (root: string, relPath: string, content: string, mode?: number) => {
  const full = join(root, relPath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  if (mode !== undefined) chmodSync(full, mode)
}

const HOST_TARGET: TargetInfo = {
  platform: process.platform,
  arch: process.arch,
  id: `${process.platform}-${process.arch}`,
}

const createSandboxRepo = (options: { betaIcons?: boolean } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'as-tauri-stage-'))
  writeFile(root, 'out/main/kernel/index.js', 'export const kernel = 1\n')
  writeFile(root, 'out/main/cli/studio.js', 'export const cli = 1\n')
  writeFile(root, 'out/main/chunks/shared-abc.js', 'export const shared = 1\n')
  writeFile(root, 'out/main/index.js', 'require("electron")\n')
  writeFile(root, 'out/preload/index.js', 'require("electron")\n')
  const addPnpmPackage = (name: string, storeEntry: string, files: Record<string, string>) => {
    const storeRel = `node_modules/.pnpm/${storeEntry}/node_modules/${name}`
    for (const [file, content] of Object.entries(files)) {
      writeFile(root, `${storeRel}/${file}`, content)
    }
    const link = join(root, 'node_modules', ...name.split('/'))
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(join(root, storeRel), link, 'dir')
  }
  const platformPkg = `@lydell/node-pty-${HOST_TARGET.id}`
  addPnpmPackage('@lydell/node-pty', '@lydell+node-pty@1.2.0-beta.15', {
    'package.json': JSON.stringify({
      name: '@lydell/node-pty',
      exports: { '.': './index.js' },
      optionalDependencies: { [platformPkg]: '1.2.0-beta.15' },
    }),
    'index.js': 'module.exports = {}\n',
    'node-pty.d.ts': 'export {}\n',
    'README.md': 'readme\n',
    LICENSE: 'MIT\n',
  })
  addPnpmPackage(platformPkg, `@lydell+node-pty-${HOST_TARGET.id}@1.2.0-beta.15`, {
    'package.json': JSON.stringify({ name: platformPkg, exports: './lib/index.js' }),
    'lib/index.js': 'module.exports = {}\n',
    [`prebuilds/${HOST_TARGET.id}/pty.node`]: 'binary\n',
    [`prebuilds/${HOST_TARGET.id}/conpty.node`]: 'binary\n',
    [`prebuilds/${HOST_TARGET.id}/conpty_console_list.node`]: 'binary\n',
    [`prebuilds/${HOST_TARGET.id}/conpty/conpty.dll`]: 'binary\n',
    [`prebuilds/${HOST_TARGET.id}/conpty/OpenConsole.exe`]: 'binary\n',
    [`prebuilds/${HOST_TARGET.id}/spawn-helper`]: '#!/bin/sh\n',
    'README.md': 'readme\n',
    LICENSE: 'MIT\n',
  })
  chmodSync(
    join(
      root,
      `node_modules/.pnpm/@lydell+node-pty-${HOST_TARGET.id}@1.2.0-beta.15/node_modules/${platformPkg}/prebuilds/${HOST_TARGET.id}/spawn-helper`
    ),
    0o755
  )
  addPnpmPackage('@xterm/headless', '@xterm+headless@6.1.0-beta.338', {
    'package.json': JSON.stringify({ name: '@xterm/headless', main: 'lib-headless/x.js' }),
    'lib-headless/x.js': 'module.exports = {}\n',
    'lib-headless/x.js.map': '{}\n',
    'typings/x.d.ts': 'export {}\n',
  })
  addPnpmPackage('@xterm/addon-serialize', '@xterm+addon-serialize@0.15.0-beta.334', {
    'package.json': JSON.stringify({ name: '@xterm/addon-serialize', main: 'lib/a.js' }),
    'lib/a.js': 'module.exports = {}\n',
    'src/SerializeAddon.ts': 'export {}\n',
  })
  addPnpmPackage('ws', 'ws@8.23.1', {
    'package.json': JSON.stringify({ name: 'ws', main: 'index.js' }),
    'index.js': 'module.exports = {}\n',
    'lib/websocket.js': 'module.exports = {}\n',
    'test/ws.test.js': 'test\n',
    LICENSE: 'MIT\n',
  })
  writeFile(root, 'node_modules/electron/package.json', '{"name":"electron"}\n')
  writeFile(root, 'skills/agent-studio/SKILL.md', '# skill\n')
  writeFile(root, 'skills/agent-studio/references/cli.md', '# cli\n')
  writeFile(root, 'package.json', '{"name":"agent-studio","type":"module"}\n')
  for (const icon of ['icon.png', 'icon.icns', 'icon.ico'])
    writeFile(root, `resources/${icon}`, 'i')
  if (options.betaIcons) {
    for (const icon of ['icon-beta.png', 'icon-beta.icns', 'icon-beta.ico']) {
      writeFile(root, `resources/${icon}`, 'b')
    }
  }
  writeFile(root, 'LICENSE', 'MIT\n')
  writeFile(root, 'THIRD_PARTY_NOTICES.md', 'notices\n')
  writeFile(root, 'fake-node/LICENSE', 'Node license\n')
  writeFile(root, 'fake-node/bin/npx', '#!/bin/sh\necho npx\n', 0o755)
  writeFile(root, 'fake-node/lib/node_modules/global-wrapper/index.js', 'wrapper\n')
  const fakeNode = join(
    root,
    'fake-node',
    'bin',
    process.platform === 'win32' ? 'node.exe' : 'node'
  )
  writeFile(
    root,
    `fake-node/bin/${process.platform === 'win32' ? 'node.exe' : 'node'}`,
    '#!/bin/sh\necho 24.22.2\n',
    0o755
  )
  return { root, fakeNode }
}

describe('tauri packaging script contract', () => {
  let pkgMod: PackageTauriModule
  beforeAll(async () => {
    pkgMod = await importScript<PackageTauriModule>('scripts/package-tauri.mjs')
  })

  const runDry = (args: string[] = []) =>
    JSON.parse(
      execFileSync(process.execPath, ['scripts/package-tauri.mjs', '--dry-run', ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          AGENT_STUDIO_BUILD_SHA: TEST_SHA,
          AGENT_STUDIO_TAURI_OUT_DIR: '',
        },
      })
    ) as {
      channel: string
      version: string
      shortSha: string
      outDir: string
      tauriArgs: string[]
      env: Record<string, string>
    }

  // On Windows hosts (MSVC toolchain, per CI/Release-Eng setup) packaging appends the CRT-disabled
  // metabuild overlay; macOS/Linux plans remain byte-identical (no overlay, no windowsCrt field).
  const windowsCrtArgs = () =>
    process.platform === 'win32'
      ? ['--config', JSON.stringify({ build: { windows: { staticVCRuntime: false } } })]
      : []

  it('builds stable args with only the packaging overlay and keeps package.json version', () => {
    const pkg = readJson('package.json') as { version: string; scripts: Record<string, string> }
    const plan = runDry()
    expect(plan.channel).toBe('stable')
    expect(plan.version).toBe(pkg.version)
    expect(plan.shortSha).toBe('abc1234')
    expect(plan.outDir).toBe(join(REPO_ROOT, 'release-tauri', pkg.version))
    expect(plan.tauriArgs).toEqual([
      'tauri',
      'build',
      '--ci',
      '--bundles',
      ({ darwin: 'app', win32: 'nsis' } as Record<string, string>)[process.platform] ?? 'dmg',
      '--config',
      'src-tauri/tauri.bundle.conf.json',
      ...windowsCrtArgs(),
    ])
    expect(plan.tauriArgs).not.toContain('src-tauri/tauri.beta.conf.json')
    if (process.platform === 'win32') expect(plan).toHaveProperty('windowsCrt.static', true)
    else expect(plan).not.toHaveProperty('windowsCrt')
    expect(
      pkgMod.buildTauriArgs({
        channel: 'stable',
        bundles: 'dmg',
        version: '0.8.0',
        platform: 'darwin',
      })
    ).toContain('app')
    expect(
      pkgMod.buildTauriArgs({
        channel: 'stable',
        bundles: 'dmg',
        version: '0.8.0',
        platform: 'linux',
      })
    ).toContain('dmg')
    expect(plan.env).toEqual({
      AGENT_STUDIO_CHANNEL: 'stable',
      AGENT_STUDIO_BUILD_SHA: TEST_SHA,
    })
    expect(runDry(['--bundles', 'app']).tauriArgs).toContain('app')
    expect(pkg.scripts['dist:tauri']).toBe('node scripts/package-tauri.mjs')
    expect(pkg.scripts['dist:tauri:beta']).toBe('node scripts/package-tauri.mjs --channel beta')
    expect(pkg.scripts['dist:tauri:dir']).toBe('node scripts/package-tauri.mjs --bundles app')
    expect(pkg.scripts['dist:tauri:beta:dir']).toBe(
      'node scripts/package-tauri.mjs --channel beta --bundles app'
    )
  })

  it('pairs bundle + beta overlays with the beta version JSON and sha7 build metadata', () => {
    const pkg = readJson('package.json') as { version: string }
    const expectedVersion = `${pkg.version.split('-')[0]}-beta.abc1234`
    const plan = runDry(['--channel', 'beta'])
    expect(plan.channel).toBe('beta')
    expect(plan.version).toMatch(/^\d+\.\d+\.\d+-beta\.abc1234$/)
    expect(plan.version).toBe(expectedVersion)
    expect(plan.outDir).toBe(join(REPO_ROOT, 'release-tauri-beta', expectedVersion))
    expect(plan.tauriArgs).toEqual([
      'tauri',
      'build',
      '--ci',
      '--bundles',
      ({ darwin: 'app', win32: 'nsis' } as Record<string, string>)[process.platform] ?? 'dmg',
      '--config',
      'src-tauri/tauri.bundle.conf.json',
      '--config',
      'src-tauri/tauri.beta.conf.json',
      '--config',
      JSON.stringify({ version: expectedVersion }),
      ...windowsCrtArgs(),
    ])
    expect(plan.env).toEqual({ AGENT_STUDIO_CHANNEL: 'beta', AGENT_STUDIO_BUILD_SHA: 'abc1234' })
    expect(pkgMod.resolveVersion('beta', '0.8.0', '58250c5c332f')).toBe('0.8.0-beta.58250c5')
    expect(pkgMod.resolveVersion('beta', '0.8.0-beta.old', '58250c5c332f')).toBe(
      '0.8.0-beta.58250c5'
    )
    expect(pkgMod.resolveVersion('stable', '0.8.0', '58250c5c332f')).toBe('0.8.0')
    expect(pkgMod.artifactFileName('stable', '0.8.0')).toBe('Agent-Studio-0.8.0-arm64.dmg')
    expect(pkgMod.artifactFileName('beta', expectedVersion)).toBe(
      `Agent-Studio-Beta-${expectedVersion}-arm64.dmg`
    )
  })

  it('strips signing/Tauri/Electron env keys and forwards --no-node to the child env', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      TAURI_CONFIG: '{}',
      APPLE_SIGNING_IDENTITY: 'Developer ID',
      APPLE_CERTIFICATE: 'cert',
      APPLE_ID: 'id',
      APPLE_PASSWORD: 'pw',
      APPLE_API_KEY: 'key',
      APPLE_API_ISSUER: 'issuer',
      APPLE_API_KEY_PATH: '/tmp/key.p8',
      ELECTRON_RUN_AS_NODE: '1',
    }
    const env = pkgMod.buildChildEnv({
      channel: 'beta',
      sha: TEST_SHA,
      noNode: true,
      baseEnv,
      remapFlags: ['--remap-path-prefix=/repo=/agent-studio'],
      platform: 'darwin',
    })
    expect(env).toEqual({
      PATH: '/usr/bin',
      CI: '1',
      AGENT_STUDIO_CHANNEL: 'beta',
      AGENT_STUDIO_BUILD_SHA: 'abc1234',
      CARGO_ENCODED_RUSTFLAGS: '--remap-path-prefix=/repo=/agent-studio',
      AGENT_STUDIO_BUNDLE_NODE: '0',
    })
    expect(pkgMod.parseArgs([], 'darwin')).toEqual({
      channel: 'stable',
      bundles: 'dmg',
      outDir: '',
      dryRun: false,
      noNode: false,
    })
    expect(() => pkgMod.parseArgs(['--channel', 'canary'])).toThrow(/Unsupported channel/)
    expect(() => pkgMod.parseArgs(['--bundles', 'unknown'])).toThrow(/Unsupported bundles/)
  })

  it('defaults to the native NSIS target on Windows and keeps release asset names stable', () => {
    expect(pkgMod.parseArgs([], 'win32').bundles).toBe('nsis')
    expect(runDry(['--bundles', 'nsis']).tauriArgs).toContain('nsis')
    expect(pkgMod.windowsArtifactNames('stable', '0.9.11')).toEqual({
      bundled: 'Agent Studio_0.9.11_x64-setup.exe',
      installer: 'Agent-Studio-Setup-0.9.11-x64.exe',
      portable: 'Agent-Studio-0.9.11-x64-portable.zip',
    })
  })

  it('injects \\x1f-joined CARGO_ENCODED_RUSTFLAGS remapping cargo home, sysroot, and repo root', () => {
    const flags = pkgMod.buildRemapRustflags({
      repoRoot: REPO_ROOT,
      env: { CARGO_HOME: join(REPO_ROOT, 'package.json') },
      rustcSysroot: join(REPO_ROOT, 'src-tauri'),
    })
    expect(flags.some((f) => f.endsWith('=/cargo'))).toBe(true)
    expect(flags.some((f) => f.endsWith('=/rustup'))).toBe(true)
    expect(flags.some((f) => f.endsWith('=/agent-studio'))).toBe(true)
    const env = pkgMod.buildChildEnv({
      channel: 'stable',
      sha: TEST_SHA,
      baseEnv: {
        PATH: '/usr/bin',
        RUSTFLAGS: '-C debuginfo=2',
        CARGO_ENCODED_RUSTFLAGS: '--cfg\x1fexisting',
      },
      remapFlags: flags,
      platform: 'darwin',
    })
    expect(env.RUSTFLAGS).toBeUndefined()
    const encoded = env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ?? []
    expect(encoded.slice(0, 2)).toEqual(['--cfg', 'existing'])
    expect(encoded.slice(2)).toEqual(flags)
    const realFlags = pkgMod.buildRemapRustflags({ repoRoot: REPO_ROOT })
    expect(realFlags).toContain(
      `--remap-path-prefix=${realpathSync.native(REPO_ROOT)}=/agent-studio`
    )
  })

  it('rejects local paths, test flags, and voice DLL dependencies in release binaries', () => {
    expect(pkgMod.FORBIDDEN_BINARY_NEEDLES).toEqual(
      expect.arrayContaining([
        '/Users/',
        'C:\\Users\\',
        '/.agent-studio/tasks/',
        '\\.agent-studio\\tasks\\',
        'worktrees/',
        '--kernel-smoke',
      ])
    )
    for (const needle of [
      '/Users/alice/repo',
      'C:\\Users\\alice\\repo',
      '/repo/.agent-studio/tasks/abc',
      'C:\\repo\\.agent-studio\\tasks\\abc',
      'worktrees/rel-v080',
      '--kernel-smoke',
      'sherpa-onnx-c-api.dll',
      'onnxruntime.dll',
    ]) {
      expect(
        pkgMod.findForbiddenBinaryStrings(Buffer.from(`prefix\0${needle}\0suffix`))
      ).not.toEqual([])
    }
    expect(
      pkgMod.findForbiddenBinaryStrings(
        Buffer.from(
          '/agent-studio/src-tauri../out/main/kernel/index.js\0/cargo/registry\0/rustup/src\0.agent-studio/tasks/{safe_id}/clipboard/{file_name}'
        )
      )
    ).toEqual([])
  })

  it('requires the bundled Node binary and LICENSE in packaged app resources', () => {
    expect(pkgMod.requiredAppResources('darwin')).toEqual(
      expect.arrayContaining(['runtime/node/bin/node', 'runtime/node/LICENSE'])
    )
    expect(pkgMod.requiredAppResources('win32')).toEqual(
      expect.arrayContaining(['runtime/node/bin/node.exe', 'runtime/node/LICENSE'])
    )
    expect(pkgMod.requiredAppResources('darwin', { requireNode: false })).not.toContain(
      'runtime/node/bin/node'
    )
  })

  it('refuses Applications dirs, stable and beta data dirs, and their subdirectories', () => {
    for (const dir of [
      '/Applications',
      '/Applications/Agent Studio.app',
      join(homedir(), 'Applications'),
      join(homedir(), 'Applications', 'beta'),
      join(homedir(), '.agent-studio'),
      join(homedir(), '.agent-studio', 'dist'),
      join(homedir(), '.agent-studio-beta'),
      join(homedir(), '.agent-studio-beta', 'dist'),
    ]) {
      expect(() => pkgMod.assertSafeOutputDir(dir)).toThrow(/protected path/)
      expect(() => runDry(['--out-dir', dir])).toThrow()
    }
  })

  it('allows sibling paths that merely share a name prefix with protected dirs', () => {
    const homeReal = realpathSync.native(homedir())
    expect(runDry(['--out-dir', '/Applications-beta']).outDir).toBe(resolve('/Applications-beta'))
    expect(runDry(['--out-dir', join(homedir(), 'Applications-beta')]).outDir).toBe(
      join(homeReal, 'Applications-beta')
    )
    expect(runDry(['--out-dir', join(homedir(), '.agent-studio-beta-extra')]).outDir).toBe(
      join(homeReal, '.agent-studio-beta-extra')
    )
    expect(runDry(['--channel', 'beta', '--out-dir', '/Applications-beta']).outDir).toBe(
      resolve('/Applications-beta')
    )
  })
})

describe('tauri config invariants', () => {
  it('wires beforeBuildCommand and ad-hoc hardened-runtime signing without bundle.resources', () => {
    const conf = readJson('src-tauri/tauri.conf.json') as {
      build: { beforeBuildCommand?: string }
      bundle: { macOS: Record<string, unknown>; resources?: unknown }
    }
    const beforeBuild = conf.build.beforeBuildCommand ?? ''
    expect(beforeBuild).toContain('pnpm build')
    expect(beforeBuild).toContain('pnpm audit:boundaries')
    expect(beforeBuild).toContain('node scripts/stage-tauri-runtime.mjs')
    expect(conf.bundle.macOS.signingIdentity).toBe('-')
    expect(conf.bundle.macOS.hardenedRuntime).toBe(true)
    expect(conf.bundle.macOS.entitlements).toBe('Entitlements.plist')
    expect(conf.bundle.resources).toBeUndefined()
    const entitlementsPath = join(REPO_ROOT, 'src-tauri', String(conf.bundle.macOS.entitlements))
    expect(existsSync(entitlementsPath)).toBe(true)
    const plist = readFileSync(entitlementsPath, 'utf8')
    expect(plist).toContain('<plist version="1.0">')
    expect(plist).toContain('<key>com.apple.security.device.audio-input</key>')
    expect(plist).toContain('<true/>')
  })

  it('keeps runtime and legal resources in the packaging-only overlay and ignores staging dirs', () => {
    const overlay = readJson('src-tauri/tauri.bundle.conf.json') as {
      bundle: { resources: Record<string, string> }
    }
    expect(overlay.bundle.resources).toEqual({
      '../.tauri-staging/runtime': 'runtime/',
      '../LICENSE': 'LICENSE',
      '../THIRD_PARTY_NOTICES.md': 'THIRD_PARTY_NOTICES.md',
    })
    const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8').split('\n')
    expect(gitignore).toEqual(
      expect.arrayContaining(['/.tauri-staging/', '/release-tauri/', '/release-tauri-beta/'])
    )
  })
})

describe('stage-tauri-runtime staging and self-checks', () => {
  let stageMod: StageRuntimeModule
  let sandboxRoot = ''

  beforeAll(async () => {
    stageMod = await importScript<StageRuntimeModule>('scripts/stage-tauri-runtime.mjs')
  })

  afterEach(() => {
    if (sandboxRoot) rmSync(sandboxRoot, { recursive: true, force: true })
    sandboxRoot = ''
  })

  const listAll = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name)
      return entry.isDirectory() ? listAll(full) : [full]
    })

  it('normalizes channel, Tauri target aliases, node toggle, and package exclusions', () => {
    expect(stageMod.resolveChannel({ AGENT_STUDIO_CHANNEL: '  BETA ' })).toBe('beta')
    expect(stageMod.resolveChannel({ AGENT_STUDIO_CHANNEL: 'canary' })).toBe('stable')
    expect(
      stageMod.resolveTarget({ TAURI_ENV_PLATFORM: 'windows', TAURI_ENV_ARCH: 'aarch64' }).id
    ).toBe('win32-arm64')
    expect(
      stageMod.resolveTarget({ TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_ARCH: 'x86_64' }).id
    ).toBe('darwin-x64')
    expect(stageMod.shouldBundleNode({ noNode: false }, { AGENT_STUDIO_BUNDLE_NODE: '0' })).toBe(
      false
    )
    expect(stageMod.shouldBundleNode({ noNode: true }, {})).toBe(false)
    expect(stageMod.shouldBundleNode({ noNode: false }, {})).toBe(true)
    for (const excluded of ['a.js.map', 'src/x.ts', 'test/a.js', 'tests/a.js', 'docs/a.md']) {
      expect(stageMod.isExcludedPackageEntry(excluded, false)).toBe(true)
    }
    for (const excluded of [
      'typings/a.d.ts',
      'node-pty.d.ts',
      'conpty.pdb',
      'README.md',
      'CHANGELOG.md',
    ]) {
      expect(stageMod.isExcludedPackageEntry(excluded, false)).toBe(true)
    }
    expect(stageMod.isExcludedPackageEntry('HISTORY', false)).toBe(true)
    expect(stageMod.isExcludedPackageEntry('.DS_Store', false)).toBe(true)
    expect(stageMod.isExcludedPackageEntry('site-demos', true)).toBe(true)
    expect(stageMod.isExcludedPackageEntry('LICENSE', false)).toBe(false)
    expect(stageMod.isExcludedPackageEntry('lib/index.js', false)).toBe(false)
    expect(stageMod.requiredRuntimePaths('stable', HOST_TARGET)).toHaveLength(14)
    expect(stageMod.requiredRuntimePaths('beta', HOST_TARGET)).toHaveLength(17)
  })

  it.skipIf(process.platform === 'win32')(
    'stages the 15 stable runtime items with dereferenced deps, bundled node only, and passes --check',
    () => {
      const sandbox = createSandboxRepo()
      sandboxRoot = sandbox.root
      const summary = stageMod.stageRuntime({
        repoRoot: sandbox.root,
        channel: 'stable',
        target: HOST_TARGET,
        env: { AGENT_STUDIO_BUNDLE_NODE_BIN: sandbox.fakeNode },
      })
      expect(summary).toMatchObject({
        channel: 'stable',
        target: HOST_TARGET.id,
        nodeBundled: true,
        nodeVersion: '24.22.2',
      })
      expect(summary.files).toBeGreaterThan(15)
      expect(summary.bytes).toBeGreaterThan(0)
      const runtime = join(sandbox.root, '.tauri-staging', 'runtime')
      const staged = listAll(runtime).map((file) => file.slice(runtime.length + 1))
      expect(staged).toContain('node_modules/@lydell/node-pty/LICENSE')
      expect(staged).toContain(`node_modules/@lydell/node-pty-${HOST_TARGET.id}/LICENSE`)
      expect(staged).toContain('skills/agent-studio/references/cli.md')
      expect(staged.filter((rel) => rel.endsWith('.map') || rel.endsWith('.d.ts'))).toEqual([])
      expect(staged.filter((rel) => /README|\/src\/|\/typings\/|\/test\//.test(rel))).toEqual([])
      expect(staged).not.toContain('out/main/index.js')
      expect(staged.some((rel) => rel.startsWith('out/preload'))).toBe(false)
      expect(staged.some((rel) => rel.includes('electron') || rel.includes('icon-beta'))).toBe(
        false
      )
      expect(readdirSync(join(runtime, 'node')).sort()).toEqual(['LICENSE', 'bin'])
      expect(readdirSync(join(runtime, 'node', 'bin'))).toEqual(['node'])
      expect(statSync(join(runtime, 'node', 'bin', 'node')).mode & 0o777).toBe(0o755)
      const helper = join(
        runtime,
        `node_modules/@lydell/node-pty-${HOST_TARGET.id}/prebuilds/${HOST_TARGET.id}/spawn-helper`
      )
      expect(statSync(helper).mode & 0o777).toBe(0o755)
      expect(listAll(runtime).some((file) => lstatSync(file).isSymbolicLink())).toBe(false)
      const checked = stageMod.stageRuntime({
        repoRoot: sandbox.root,
        channel: 'stable',
        target: HOST_TARGET,
        checkOnly: true,
        env: {},
      })
      expect(checked).toEqual(summary)
    }
  )

  it('rejects a missing model when packaging requires voice', () => {
    sandboxRoot = createSandboxRepo().root
    expect(() =>
      stageMod.stageRuntime({
        repoRoot: sandboxRoot,
        target: HOST_TARGET,
        bundleNode: false,
        env: { AGENT_STUDIO_REQUIRE_VOICE: '1' },
      })
    ).toThrow(/Voice model cache missing/)
  })

  it('checks the staged voice files without rebuilding or falling back to the cache', () => {
    sandboxRoot = createSandboxRepo().root
    const config = {
      repoRoot: sandboxRoot,
      channel: 'stable',
      target: HOST_TARGET,
      bundleNode: false,
    }
    stageMod.stageRuntime({ ...config, env: {} })
    const check = (env: NodeJS.ProcessEnv) =>
      stageMod.stageRuntime({ ...config, checkOnly: true, env })
    expect(check({})).toMatchObject({ voiceStaged: false })
    expect(() => check({ AGENT_STUDIO_REQUIRE_VOICE: '1' })).toThrow(/Staged voice model missing/)
    const model = '.tauri-staging/runtime/voice/asr/encoder.int8.onnx'
    writeFile(sandboxRoot, model, 'truncated')
    expect(() => check({})).toThrow(/Staged voice model corrupt: encoder\.int8\.onnx/)
    expect(readFileSync(join(sandboxRoot, model), 'utf8')).toBe('truncated')
  })

  it('stages tiny pinned contract files into voice/asr, wipes stale legacy dirs, check-only never reads cache', () => {
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    sandboxRoot = createSandboxRepo().root
    const files = [
      { name: 'enc.bin', bytes: 3, sha256: sha('enc') },
      { name: 'lic.txt', bytes: 3, sha256: sha('lic') },
    ]
    writeFile(sandboxRoot, '.voice-model/asr/enc.bin', 'enc')
    writeFile(sandboxRoot, '.voice-model/asr/lic.txt', 'lic')
    const legacyDir = join(sandboxRoot, '.tauri-staging/runtime/voice/sensevoice')
    writeFile(sandboxRoot, '.tauri-staging/runtime/voice/sensevoice/leftover.onnx', 'stale')
    const config = {
      repoRoot: sandboxRoot,
      channel: 'stable' as const,
      target: HOST_TARGET,
      bundleNode: false,
      voiceFiles: files,
    }
    expect(stageMod.stageRuntime({ ...config, env: {} }).voiceStaged).toBe(true)
    const stagedDir = join(sandboxRoot, '.tauri-staging/runtime/voice/asr')
    expect(readFileSync(join(stagedDir, 'enc.bin'), 'utf8')).toBe('enc')
    expect(existsSync(legacyDir)).toBe(false)
    expect(() =>
      stageMod.stageRuntime({
        ...config,
        env: { AGENT_STUDIO_REQUIRE_VOICE: '1' },
        voiceFiles: [...files, { name: 'missing.bin', bytes: 1, sha256: sha('m') }],
      })
    ).toThrow(/Voice model cache corrupt: missing\.bin/)
    // Corrupting the cache afterwards must not affect check-only (staged copy is verified instead).
    writeFile(sandboxRoot, '.voice-model/asr/enc.bin', 'bad!')
    expect(
      stageMod.stageRuntime({
        ...config,
        checkOnly: true,
        env: { AGENT_STUDIO_REQUIRE_VOICE: '1' },
      }).voiceStaged
    ).toBe(true)
    writeFileSync(join(stagedDir, 'lic.txt'), 'bad')
    expect(() => stageMod.stageRuntime({ ...config, checkOnly: true, env: {} })).toThrow(
      /Staged voice model corrupt: lic\.txt/
    )
    mkdirSync(legacyDir, { recursive: true })
    expect(() => stageMod.stageRuntime({ ...config, checkOnly: true, env: {} })).toThrow(
      /Stale legacy voice staging/
    )
    rmSync(legacyDir, { recursive: true, force: true })
    expect(() =>
      stageMod.stageRuntime({ ...config, env: { AGENT_STUDIO_REQUIRE_VOICE: '1' } })
    ).toThrow(/Voice model cache corrupt: enc\.bin/)
  })

  it('requires beta icons on beta, rejects Node < 24, and supports --no-node', () => {
    const sandbox = createSandboxRepo()
    sandboxRoot = sandbox.root
    expect(() =>
      stageMod.stageRuntime({ repoRoot: sandbox.root, channel: 'beta', bundleNode: false })
    ).toThrow(/icon-beta\.png/)
    const fixture = join(sandbox.root, 'node-version.cjs')
    writeFileSync(fixture, "Object.defineProperty(process.versions, 'node', { value: '22.11.0' })")
    vi.stubEnv('NODE_OPTIONS', `--require="${fixture.replaceAll('\\', '/')}"`)
    try {
      expect(() =>
        stageMod.stageRuntime({
          repoRoot: sandbox.root,
          channel: 'stable',
          target: HOST_TARGET,
          env: { AGENT_STUDIO_BUNDLE_NODE_BIN: process.execPath },
        })
      ).toThrow(/>= 24.*22\.11\.0/)
    } finally {
      vi.unstubAllEnvs()
    }
    const noNode = stageMod.stageRuntime({
      repoRoot: sandbox.root,
      channel: 'stable',
      target: HOST_TARGET,
      bundleNode: false,
      env: {},
    })
    expect(noNode).toMatchObject({ nodeBundled: false, nodeVersion: null })
    expect(existsSync(join(sandbox.root, '.tauri-staging', 'runtime', 'node'))).toBe(false)
    const withBeta = createSandboxRepo({ betaIcons: true })
    const beta = stageMod.stageRuntime({
      repoRoot: withBeta.root,
      channel: 'beta',
      target: HOST_TARGET,
      bundleNode: false,
      env: {},
    })
    expect(beta.channel).toBe('beta')
    rmSync(withBeta.root, { recursive: true, force: true })
  })

  it('fails self-checks on electron imports, symlinks, and symlinked staging roots', () => {
    const sandbox = createSandboxRepo()
    sandboxRoot = sandbox.root
    stageMod.stageRuntime({
      repoRoot: sandbox.root,
      channel: 'stable',
      target: HOST_TARGET,
      bundleNode: false,
      env: {},
    })
    const runtime = join(sandbox.root, '.tauri-staging', 'runtime')
    writeFileSync(join(runtime, 'out/main/chunks/bad.js'), 'import "electron"\n')
    expect(() =>
      stageMod.stageRuntime({
        repoRoot: sandbox.root,
        channel: 'stable',
        target: HOST_TARGET,
        bundleNode: false,
        checkOnly: true,
      })
    ).toThrow(/electron import/)
    rmSync(join(runtime, 'out/main/chunks/bad.js'))
    symlinkSync(join(runtime, 'LICENSE'), join(runtime, 'link-license'))
    expect(() =>
      stageMod.stageRuntime({
        repoRoot: sandbox.root,
        channel: 'stable',
        target: HOST_TARGET,
        bundleNode: false,
        checkOnly: true,
      })
    ).toThrow(/symlink not allowed/)
    const linked = createSandboxRepo()
    mkdirSync(join(linked.root, '.tauri-staging'))
    symlinkSync(tmpdir(), join(linked.root, '.tauri-staging', 'runtime'), 'dir')
    expect(() =>
      stageMod.stageRuntime({
        repoRoot: linked.root,
        channel: 'stable',
        target: HOST_TARGET,
        bundleNode: false,
      })
    ).toThrow(/Refuse symlinked staging path/)
    rmSync(linked.root, { recursive: true, force: true })
  })
})
