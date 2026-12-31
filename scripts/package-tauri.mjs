#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildInstallerApp, planDmgLayout } from './build-mac-installer.mjs'
import {
  ASR_FILES,
  ASR_RESOURCE_PATHS,
  ASR_SUBDIR,
  cachedFileState,
  LEGACY_VOICE_SUBDIR,
} from './fetch-voice-model.mjs'
import { buildDsStore } from './mac-installer/dsstore.mjs'
import { renderDmgBackgroundTiff } from './mac-installer/generate-assets.mjs'
import { verifyWindowsReleaseBinaries } from './verify-windows-pe.mjs'
import {
  buildEncodedRustflags,
  DEPRECATED_VC_RUNTIME_ENV,
  joinEncodedFlags,
  resolveWindowsCrtPolicy,
  windowsMsvcTauriConfigOverlay,
} from './windows-msvc-crt.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLE_CONFIG = 'src-tauri/tauri.bundle.conf.json'
const BETA_CONFIG = 'src-tauri/tauri.beta.conf.json'
const CHANNELS = {
  stable: {
    productName: 'Agent Studio',
    appId: 'dev.agentstudio.app',
    artifactPrefix: 'Agent-Studio',
    defaultOutRoot: 'release-tauri',
  },
  beta: {
    productName: 'Agent Studio Beta',
    appId: 'dev.agentstudio.app.beta',
    artifactPrefix: 'Agent-Studio-Beta',
    defaultOutRoot: 'release-tauri-beta',
  },
}
const BUNDLES = new Set(['dmg', 'app', 'nsis'])
const BETA_ASSETS = [
  'src-tauri/icons-beta/icon.icns',
  'resources/icon-beta.png',
  'resources/icon-beta.icns',
  'resources/icon-beta.ico',
]
const STRIPPED_ENV_KEYS = new Set([
  'TAURI_CONFIG',
  'APPLE_SIGNING_IDENTITY',
  'APPLE_CERTIFICATE',
  'APPLE_ID',
  'APPLE_PASSWORD',
  'APPLE_API_KEY',
  'APPLE_API_ISSUER',
  'APPLE_API_KEY_PATH',
  'ELECTRON_RUN_AS_NODE',
  'RUSTFLAGS',
])
export const requiredAppResources = (
  platform = process.platform,
  { requireNode = true, voice = false } = {}
) => [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'runtime/out/main/kernel/index.js',
  'runtime/out/main/cli/studio.js',
  'runtime/skills/agent-studio/SKILL.md',
  ...(requireNode
    ? [`runtime/node/bin/${platform === 'win32' ? 'node.exe' : 'node'}`, 'runtime/node/LICENSE']
    : []),
  ...(voice ? [...ASR_RESOURCE_PATHS] : []),
]

const voicePlanSummary = (repoRoot = REPO_ROOT) => {
  let status
  try {
    status = verifyStagedVoiceContract(repoRoot)
  } catch (err) {
    status = { staged: true, problems: [err instanceof Error ? err.message : String(err)] }
  }
  return {
    dir: `runtime/voice/${ASR_SUBDIR}`,
    resources: ASR_RESOURCE_PATHS.length,
    staged: status.staged,
    verified: status.staged && status.problems.length === 0,
    problems: status.problems,
  }
}

export const PACKAGE_SIZE_CAP_BYTES = 300_000_000

export const assertPackageSizeWithinCap = (bytes, label, cap = PACKAGE_SIZE_CAP_BYTES) => {
  if (bytes > cap) {
    throw new Error(
      `${label} is ${bytes} bytes, exceeding the ${cap}-byte package cap by ${bytes - cap} bytes`
    )
  }
}

// Any staged voice presence triggers loud contract verification below (never silently drops voice).
export const voiceModelStaged = (repoRoot = REPO_ROOT, files = ASR_FILES) => {
  const voiceDir = join(repoRoot, '.tauri-staging', 'runtime', 'voice')
  return (
    existsSync(join(voiceDir, ASR_SUBDIR)) ||
    existsSync(join(voiceDir, LEGACY_VOICE_SUBDIR)) ||
    files.some((file) => existsSync(join(voiceDir, ASR_SUBDIR, file.name)))
  )
}

export const voiceContractProblems = (dir, files = ASR_FILES) => {
  const problems = []
  for (const file of files) {
    const { state } = cachedFileState(dir, file)
    if (state !== 'ok') problems.push(`${file.name} (${state})`)
  }
  return problems
}

export const verifyStagedVoiceContract = (repoRoot = REPO_ROOT, files = ASR_FILES) => {
  const runtimeVoice = join(repoRoot, '.tauri-staging', 'runtime', 'voice')
  if (existsSync(join(runtimeVoice, LEGACY_VOICE_SUBDIR))) {
    throw new Error(
      `Stale legacy staged voice directory (runtime/voice/${LEGACY_VOICE_SUBDIR}); re-run node scripts/stage-tauri-runtime.mjs`
    )
  }
  const asrDir = join(runtimeVoice, ASR_SUBDIR)
  if (!existsSync(asrDir)) return { staged: false, problems: [] }
  const problems = voiceContractProblems(asrDir, files)
  return { staged: true, problems }
}

const assertStagedVoiceReady = (repoRoot = REPO_ROOT) => {
  const { staged, problems } = verifyStagedVoiceContract(repoRoot)
  if (problems.length > 0) {
    throw new Error(
      `Staged voice contract failed verification: ${problems.join(', ')}. Run node scripts/fetch-voice-model.mjs and node scripts/stage-tauri-runtime.mjs.`
    )
  }
  return staged
}

export const FORBIDDEN_BINARY_NEEDLES = [
  '/Users/',
  'C:\\Users\\',
  'C:\\\\Users\\\\',
  '/.agent-studio/tasks/',
  '\\.agent-studio\\tasks\\',
  'worktrees/',
  '--kernel-smoke',
  'sherpa-onnx-c-api.dll',
  'onnxruntime.dll',
]

export const parseArgs = (argv, platform = process.platform) => {
  const bundles = platform === 'win32' ? 'nsis' : 'dmg'
  const options = { channel: 'stable', bundles, outDir: '', dryRun: false, noNode: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--no-node') options.noNode = true
    else if (arg === '--channel') options.channel = argv[++i] ?? ''
    else if (arg === '--bundles') options.bundles = argv[++i] ?? ''
    else if (arg === '--out-dir') options.outDir = argv[++i] ?? ''
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!Object.hasOwn(CHANNELS, options.channel)) {
    throw new Error(`Unsupported channel: ${options.channel || '(missing)'} (expected stable|beta)`)
  }
  if (!BUNDLES.has(options.bundles)) {
    throw new Error(
      `Unsupported bundles: ${options.bundles || '(missing)'} (expected dmg|app|nsis)`
    )
  }
  return options
}

export const resolveGitSha = (env = process.env) => {
  const explicit = env.AGENT_STUDIO_BUILD_SHA?.trim()
  if (explicit) return explicit.slice(0, 12)
  return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim()
}

export const resolveVersion = (channel, pkgVersion, sha) => {
  if (channel !== 'beta') return pkgVersion
  return `${String(pkgVersion).split('-')[0]}-beta.${sha.slice(0, 7)}`
}

const lstatIfExists = (path) => {
  try {
    return lstatSync(path)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null
    throw err
  }
}

const resolveExisting = (abs) => {
  const tail = []
  let cur = abs
  while (!lstatIfExists(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    tail.unshift(basename(cur))
    cur = parent
  }
  return resolve(realpathSync.native(cur), ...tail)
}

const isSameOrInside = (parent, child) => {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export const assertSafeOutputDir = (outDir) => {
  const resolved = resolve(outDir)
  const protectedDirs = [
    '/Applications',
    join(homedir(), 'Applications'),
    join(homedir(), '.agent-studio'),
    join(homedir(), '.agent-studio-beta'),
  ].map((dir) => resolve(dir))
  const lexicalHit = protectedDirs.find((dir) => isSameOrInside(dir, resolved))
  if (lexicalHit) throw new Error(`Refusing to package into protected path ${lexicalHit}`)
  const canonical = resolveExisting(resolved)
  const realHit = protectedDirs
    .map((dir) => resolveExisting(dir))
    .find((dir) => isSameOrInside(dir, canonical))
  if (realHit) throw new Error(`Refusing to package into protected path ${realHit}`)
  return canonical
}

export const resolveOutDir = ({ channel, version, outDir = '', env = process.env }) => {
  const explicit = outDir.trim() || env.AGENT_STUDIO_TAURI_OUT_DIR?.trim() || ''
  const target = explicit || join(REPO_ROOT, CHANNELS[channel].defaultOutRoot, version)
  return assertSafeOutputDir(target)
}

export const resolveTauriBundles = (bundles, platform = process.platform) =>
  bundles === 'dmg' && platform === 'darwin' ? 'app' : bundles

export const buildTauriArgs = ({
  channel,
  bundles = 'dmg',
  version,
  platform = process.platform,
  crtPolicy = null,
}) => {
  const crtOverlay = windowsMsvcTauriConfigOverlay(crtPolicy)
  return [
    'tauri',
    'build',
    '--ci',
    '--bundles',
    resolveTauriBundles(bundles, platform),
    '--config',
    BUNDLE_CONFIG,
    ...(channel === 'beta'
      ? ['--config', BETA_CONFIG, '--config', JSON.stringify({ version })]
      : []),
    ...(crtOverlay ? ['--config', crtOverlay] : []),
  ]
}

const realpathIfExists = (path) => {
  if (!path) return ''
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

const pathVariants = (path) => {
  if (!path) return []
  const abs = resolve(path)
  const real = realpathIfExists(abs)
  return abs === real ? [abs] : [abs, real]
}

export const buildRemapRustflags = ({
  repoRoot = REPO_ROOT,
  env = process.env,
  rustcSysroot = '',
} = {}) => {
  const cargoHome = env.CARGO_HOME?.trim() || join(homedir(), '.cargo')
  const sysroot =
    rustcSysroot || execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim()
  const mappings = [
    ...pathVariants(cargoHome).map((from) => [from, '/cargo']),
    ...pathVariants(sysroot).map((from) => [from, '/rustup']),
    ...pathVariants(repoRoot).map((from) => [from, '/agent-studio']),
  ]
  const seen = new Set()
  const flags = []
  for (const [from, to] of mappings) {
    if (!from || seen.has(from)) continue
    seen.add(from)
    flags.push(`--remap-path-prefix=${from}=${to}`)
  }
  return flags
}

export const buildChildEnv = ({
  channel,
  sha,
  noNode = false,
  baseEnv = process.env,
  remapFlags = null,
  platform = process.platform,
  targetTriple = '',
  rustcHost = undefined,
  crtPolicy = null,
}) => {
  const flags = remapFlags ?? buildRemapRustflags({ env: baseEnv })
  const policy =
    crtPolicy ?? resolveWindowsCrtPolicy({ platform, targetTriple, env: baseEnv, rustcHost })
  const strippedKeys = policy.enabled
    ? new Set([...STRIPPED_ENV_KEYS, DEPRECATED_VC_RUNTIME_ENV])
    : STRIPPED_ENV_KEYS
  const encoded = buildEncodedRustflags({
    existingEncoded: baseEnv.CARGO_ENCODED_RUSTFLAGS,
    remapFlags: flags,
    injectCrtStatic: policy.enabled,
  })
  return {
    ...Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !strippedKeys.has(key))),
    CI: '1',
    AGENT_STUDIO_CHANNEL: channel,
    AGENT_STUDIO_BUILD_SHA: channel === 'beta' ? sha.slice(0, 7) : sha,
    CARGO_ENCODED_RUSTFLAGS: joinEncodedFlags(encoded),
    ...(noNode ? { AGENT_STUDIO_BUNDLE_NODE: '0' } : {}),
  }
}

export const findForbiddenBinaryStrings = (buffer, needles = FORBIDDEN_BINARY_NEEDLES) =>
  needles.filter((needle) => buffer.includes(Buffer.from(needle, 'utf8')))

export const artifactFileName = (channel, version) =>
  `${CHANNELS[channel].artifactPrefix}-${version}-arm64.dmg`

const assertBetaAssets = (repoRoot) => {
  const missing = BETA_ASSETS.filter((rel) => !existsSync(join(repoRoot, rel)))
  if (missing.length > 0) {
    throw new Error(`Missing Beta assets (run pnpm icons:beta first): ${missing.join(', ')}`)
  }
}

const readPlistValue = (plistPath, key) => {
  const viaPlutil = spawnSync('plutil', ['-extract', key, 'raw', '-o', '-', plistPath], {
    encoding: 'utf8',
  })
  if (viaPlutil.status === 0) return viaPlutil.stdout.trim()
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath], {
    encoding: 'utf8',
  }).trim()
}

const listFilesMatching = (dir, predicate) => {
  const stack = [dir]
  const hits = []
  while (stack.length > 0) {
    const cur = stack.pop()
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (predicate(entry.name)) hits.push(full)
    }
  }
  return hits
}

const verifyAppBundle = ({ appPath, channel, version, requireNode = true, voice = false }) => {
  if (!existsSync(appPath)) throw new Error(`Built .app not found: ${appPath}`)
  const spec = CHANNELS[channel]
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  const bundleId = readPlistValue(plistPath, 'CFBundleIdentifier')
  const bundleVersion = readPlistValue(plistPath, 'CFBundleShortVersionString')
  const executable = readPlistValue(plistPath, 'CFBundleExecutable')
  const violations = []
  if (bundleId !== spec.appId) violations.push(`CFBundleIdentifier ${bundleId} != ${spec.appId}`)
  if (bundleVersion !== version) {
    violations.push(`CFBundleShortVersionString ${bundleVersion} != ${version}`)
  }
  const binPath = join(appPath, 'Contents', 'MacOS', executable)
  const fileInfo = execFileSync('file', [binPath], { encoding: 'utf8' })
  if (!fileInfo.includes('arm64')) violations.push(`executable is not arm64: ${fileInfo.trim()}`)
  for (const hit of findForbiddenBinaryStrings(readFileSync(binPath))) {
    violations.push(`forbidden string in ${executable}: ${JSON.stringify(hit)}`)
  }
  const codesign = spawnSync('codesign', ['--verify', '--strict', appPath], { encoding: 'utf8' })
  if (codesign.status !== 0) {
    violations.push(`codesign --verify --strict failed: ${(codesign.stderr || '').trim()}`)
  }
  const resourcesDir = join(appPath, 'Contents', 'Resources')
  for (const rel of requiredAppResources(process.platform, { requireNode, voice })) {
    if (!existsSync(join(resourcesDir, rel))) violations.push(`missing Contents/Resources/${rel}`)
  }
  for (const asar of listFilesMatching(appPath, (name) => name.endsWith('.asar'))) {
    violations.push(`unexpected asar archive: ${relative(appPath, asar)}`)
  }
  if (voice) {
    for (const problem of voiceContractProblems(
      join(resourcesDir, 'runtime', 'voice', ASR_SUBDIR)
    )) {
      violations.push(`packaged voice resource invalid: ${problem}`)
    }
  }
  if (violations.length > 0) {
    throw new Error(`Bundle verification failed:\n  - ${violations.join('\n  - ')}`)
  }
}

const DMG_STAGE_ROOT = join(REPO_ROOT, 'src-tauri', 'target', 'release', 'bundle', 'dmg-cli')

const removeDmgStage = (target) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('Refuse to clean DMG staging directory as root')
  }
  const rootReal = realpathSync.native(DMG_STAGE_ROOT)
  const lst = lstatIfExists(target)
  if (!lst) return
  if (lst.isSymbolicLink()) {
    unlinkSync(target)
    return
  }
  const targetReal = realpathSync.native(target)
  if (targetReal === rootReal || !isSameOrInside(rootReal, targetReal)) {
    throw new Error(`Refuse to clean path outside DMG staging root: ${targetReal}`)
  }
  const stack = [targetReal]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name)
      if (entry.isSymbolicLink()) unlinkSync(child)
      else if (entry.isDirectory()) stack.push(child)
    }
  }
  rmSync(targetReal, { recursive: true, force: true })
}

export const resolveSigningIdentity = (env = process.env) =>
  env.AGENT_STUDIO_INSTALLER_SIGN_IDENTITY?.trim() || '-'

export const planDmgForChannel = ({ channel, version, buildVersion }) => {
  const spec = CHANNELS[channel]
  return planDmgLayout({
    productName: spec.productName,
    version,
    channel,
    buildVersion,
  })
}

const createDmgWithHdiutil = ({ appPath, channel, version, buildVersion, outDmgPath }) => {
  const spec = CHANNELS[channel]
  const layout = planDmgForChannel({ channel, version, buildVersion })
  const stageDir = join(DMG_STAGE_ROOT, `${channel}-${version}`)
  const iconSrc = join(
    REPO_ROOT,
    'src-tauri',
    channel === 'beta' ? 'icons-beta' : 'icons',
    'icon.icns'
  )
  const tmpDmg = `${outDmgPath}.tmp.dmg`
  mkdirSync(DMG_STAGE_ROOT, { recursive: true })
  removeDmgStage(stageDir)
  mkdirSync(stageDir, { recursive: true })
  try {
    buildInstallerApp({
      appPath,
      outDir: stageDir,
      productName: spec.productName,
      targetBundleId: spec.appId,
      version,
      buildVersion,
      channel,
      signingIdentity: resolveSigningIdentity(),
    })
    renderDmgBackgroundTiff({
      ...layout.background,
      outPath: join(stageDir, layout.backgroundFile),
    })
    writeFileSync(join(stageDir, '.DS_Store'), buildDsStore(layout.dsStore))
    if (existsSync(iconSrc)) copyFileSync(iconSrc, join(stageDir, '.VolumeIcon.icns'))
    execFileSync(
      'hdiutil',
      [
        'create',
        '-volname',
        layout.volumeName,
        '-srcfolder',
        stageDir,
        '-ov',
        '-format',
        'UDZO',
        '-fs',
        'HFS+',
        tmpDmg,
      ],
      { stdio: 'inherit' }
    )
    renameSync(tmpDmg, outDmgPath)
  } finally {
    removeDmgStage(stageDir)
  }
  const verify = spawnSync('hdiutil', ['verify', outDmgPath], { encoding: 'utf8' })
  if (verify.status !== 0) {
    throw new Error(`hdiutil verify failed for ${outDmgPath}: ${(verify.stderr || '').trim()}`)
  }
}

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

export const windowsArtifactNames = (channel, version) => {
  const { artifactPrefix, productName } = CHANNELS[channel]
  return {
    bundled: `${productName}_${version}_x64-setup.exe`,
    installer: `${artifactPrefix}-Setup-${version}-x64.exe`,
    portable: `${artifactPrefix}-${version}-x64-portable.zip`,
  }
}

const packageWindows = (options, version, outDir, crtPolicy) => {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('NSIS packaging requires Windows x64')
  }
  const release = join(REPO_ROOT, 'src-tauri', 'target', 'release')
  const exe = 'agent-studio.exe'
  const hits = findForbiddenBinaryStrings(readFileSync(join(release, exe)))
  if (hits.length) throw new Error(`Forbidden strings in ${exe}: ${hits.join(', ')}`)
  const names = windowsArtifactNames(options.channel, version)
  const installer = join(outDir, names.installer)
  const portable = join(outDir, names.portable)
  const staging = join(REPO_ROOT, '.tauri-staging')
  const voice = voiceModelStaged(REPO_ROOT)
  for (const item of requiredAppResources('win32', { requireNode: !options.noNode, voice })) {
    const root = item.startsWith('runtime/') ? staging : REPO_ROOT
    if (!existsSync(join(root, item))) throw new Error(`Missing Windows resource: ${item}`)
  }
  assertStagedVoiceReady(REPO_ROOT)
  verifyWindowsReleaseBinaries({
    releaseDir: release,
    stagingRuntimeDir: join(staging, 'runtime'),
    crtStatic: crtPolicy?.enabled === true,
  })
  mkdirSync(outDir, { recursive: true })
  copyFileSync(join(release, 'bundle', 'nsis', names.bundled), installer)
  assertPackageSizeWithinCap(statSync(installer).size, names.installer)
  const binaries = [exe]
  if (existsSync(join(release, 'WebView2Loader.dll'))) binaries.push('WebView2Loader.dll')
  execFileSync('tar.exe', [
    '-a',
    '-cf',
    portable,
    '-C',
    release,
    ...binaries,
    '-C',
    staging,
    'runtime',
    '-C',
    REPO_ROOT,
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ])
  assertPackageSizeWithinCap(statSync(portable).size, names.portable)
  return { installer, portable }
}

const isMainModule = () =>
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

const main = () => {
  const options = parseArgs(process.argv.slice(2))
  if (options.channel === 'beta') assertBetaAssets(REPO_ROOT)
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const sha = resolveGitSha()
  const shortSha = sha.slice(0, 7)
  const version = resolveVersion(options.channel, String(pkg.version), sha)
  const outDir = resolveOutDir({ channel: options.channel, version, outDir: options.outDir })
  const crtPolicy = resolveWindowsCrtPolicy({ env: process.env })
  const env = buildChildEnv({
    channel: options.channel,
    sha,
    noNode: options.noNode,
    crtPolicy,
  })
  const tauriArgs = buildTauriArgs({
    channel: options.channel,
    bundles: options.bundles,
    version,
    crtPolicy,
  })
  if (options.dryRun) {
    const plan = {
      channel: options.channel,
      version,
      shortSha,
      outDir,
      tauriArgs,
      voice: voicePlanSummary(REPO_ROOT),
      ...(crtPolicy.enabled ? { windowsCrt: { target: crtPolicy.target, static: true } } : {}),
      env: {
        AGENT_STUDIO_CHANNEL: env.AGENT_STUDIO_CHANNEL,
        AGENT_STUDIO_BUILD_SHA: env.AGENT_STUDIO_BUILD_SHA,
      },
    }
    console.log(JSON.stringify(plan, null, 2))
    return
  }
  assertStagedVoiceReady(REPO_ROOT)
  const cli = createRequire(import.meta.url).resolve('@tauri-apps/cli/tauri.js')
  const result = spawnSync(process.execPath, [cli, ...tauriArgs.slice(1)], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  if (options.bundles === 'nsis') {
    const artifacts = packageWindows(options, version, outDir, crtPolicy)
    console.log(JSON.stringify({ channel: options.channel, version, sha, ...artifacts }, null, 2))
    return
  }
  const bundleRoot = join(REPO_ROOT, 'src-tauri', 'target', 'release', 'bundle')
  const appPath = join(bundleRoot, 'macos', `${CHANNELS[options.channel].productName}.app`)
  verifyAppBundle({
    appPath,
    channel: options.channel,
    version,
    requireNode: !options.noNode,
    voice: voiceModelStaged(REPO_ROOT),
  })
  let dmgPath = null
  let dmgBytes = null
  let dmgSha256 = null
  if (options.bundles === 'dmg') {
    if (process.platform !== 'darwin') {
      throw new Error('--bundles dmg is only supported on macOS (use --bundles app elsewhere)')
    }
    mkdirSync(outDir, { recursive: true })
    dmgPath = join(outDir, artifactFileName(options.channel, version))
    createDmgWithHdiutil({
      appPath,
      channel: options.channel,
      version,
      buildVersion: shortSha,
      outDmgPath: dmgPath,
    })
    dmgBytes = statSync(dmgPath).size
    assertPackageSizeWithinCap(dmgBytes, artifactFileName(options.channel, version))
    dmgSha256 = sha256File(dmgPath)
  }
  console.log(
    JSON.stringify(
      { channel: options.channel, version, sha, appPath, dmgPath, dmgBytes, dmgSha256, outDir },
      null,
      2
    )
  )
}

if (isMainModule()) {
  try {
    main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
