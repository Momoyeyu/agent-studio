#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cachedFileState, SENSEVOICE_FILES, WINDOWS_VOICE_DLLS } from './fetch-voice-model.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MIN_NODE_MAJOR = 24
const BASE_PACKAGES = ['@lydell/node-pty', '@xterm/addon-serialize', '@xterm/headless', 'ws']
const ALLOWED_NODE_MODULES_ROOTS = new Set(['@lydell', '@xterm', 'ws'])
const EXCLUDED_PACKAGE_DIRS = new Set(['src', 'test', 'tests', 'docs', 'typings', 'site-demos'])
const EXCLUDED_PACKAGE_FILE_RE =
  /(?:\.map|\.pdb|\.d\.ts)$|^(?:README|CHANGELOG|HISTORY)|^\.DS_Store$/i
const ELECTRON_IMPORT_RE =
  /(?:\bfrom\s*['"]electron(?:\/[^'"]*)?['"]|\bimport\s*['"]electron(?:\/[^'"]*)?['"]|\bimport\s*\(\s*['"]electron(?:\/[^'"]*)?['"]|\brequire\s*\(\s*['"]electron(?:\/[^'"]*)?['"])/
const PLATFORM_ALIASES = { windows: 'win32' }
const ARCH_ALIASES = { aarch64: 'arm64', x86_64: 'x64', i686: 'ia32', i386: 'ia32', armv7: 'arm' }

export const parseArgs = (argv) => {
  const options = { check: false, noNode: false }
  for (const arg of argv) {
    if (arg === '--check') options.check = true
    else if (arg === '--no-node') options.noNode = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

export const resolveChannel = (env = process.env) =>
  env.AGENT_STUDIO_CHANNEL?.trim().toLowerCase() === 'beta' ? 'beta' : 'stable'

export const resolveTarget = (env = process.env) => {
  const rawPlatform = env.TAURI_ENV_PLATFORM?.trim() || process.platform
  const rawArch = env.TAURI_ENV_ARCH?.trim() || process.arch
  const platform = PLATFORM_ALIASES[rawPlatform] ?? rawPlatform
  const arch = ARCH_ALIASES[rawArch] ?? rawArch
  return { platform, arch, id: `${platform}-${arch}` }
}

export const shouldBundleNode = (options, env = process.env) =>
  !options.noNode && env.AGENT_STUDIO_BUNDLE_NODE?.trim() !== '0'

export const platformPackageName = (target) => `@lydell/node-pty-${target.id}`

export const isExcludedPackageEntry = (relPath, isDirectory) => {
  const segments = relPath.split(/[\\/]+/).filter(Boolean)
  if (segments.slice(0, -1).some((seg) => EXCLUDED_PACKAGE_DIRS.has(seg))) return true
  const name = segments.at(-1) ?? ''
  return isDirectory ? EXCLUDED_PACKAGE_DIRS.has(name) : EXCLUDED_PACKAGE_FILE_RE.test(name)
}

export const requiredRuntimePaths = (channel, target) => {
  const stable = [
    'out/main/kernel/index.js',
    'out/main/cli/studio.js',
    'node_modules/@lydell/node-pty/package.json',
    `node_modules/${platformPackageName(target)}/package.json`,
    'node_modules/@xterm/headless/package.json',
    'node_modules/@xterm/addon-serialize/package.json',
    'node_modules/ws/package.json',
    'skills/agent-studio/SKILL.md',
    'package.json',
    'resources/icon.png',
    'resources/icon.icns',
    'resources/icon.ico',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ]
  if (channel !== 'beta') return stable
  return [
    ...stable,
    'resources/icon-beta.png',
    'resources/icon-beta.icns',
    'resources/icon-beta.ico',
  ]
}

const nodeBinaryName = (target) => (target.platform === 'win32' ? 'node.exe' : 'node')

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

const isStrictlyInside = (rootReal, targetReal) => {
  const rel = relative(rootReal, targetReal)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

const cleanRuntimeDir = (repoRoot) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('Refuse recursive delete as root (uid=0)')
  }
  const stagingDir = join(repoRoot, '.tauri-staging')
  const runtimeDir = join(stagingDir, 'runtime')
  if (/^\\\\[?.]\\/.test(runtimeDir)) {
    throw new Error(`Forbid extended-length staging path: ${runtimeDir}`)
  }
  for (const dir of [stagingDir, runtimeDir]) {
    if (lstatIfExists(dir)?.isSymbolicLink()) {
      throw new Error(`Refuse symlinked staging path: ${dir}`)
    }
  }
  const stagingReal = resolveExisting(stagingDir)
  const runtimeReal = resolveExisting(runtimeDir)
  if (!isStrictlyInside(stagingReal, runtimeReal)) {
    throw new Error(`Staging target escapes ${stagingReal}: ${runtimeReal}`)
  }
  if (lstatIfExists(runtimeDir)) {
    const stack = [runtimeReal]
    while (stack.length > 0) {
      const dir = stack.pop()
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const child = join(dir, entry.name)
        if (entry.isSymbolicLink()) unlinkSync(child)
        else if (entry.isDirectory()) stack.push(child)
      }
    }
    rmSync(runtimeReal, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) // qa-lint-allow: RAW_RECURSIVE_DELETE -- guarded clean of <repo>/.tauri-staging/runtime only (uid!=0, no symlink ancestors, realpath strictly inside .tauri-staging, nested symlinks pre-unlinked)
  }
  mkdirSync(runtimeReal, { recursive: true })
  return runtimeReal
}

const copyFilePreservingMode = (src, dest) => {
  const mode = statSync(src).mode & 0o777
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
  chmodSync(dest, mode)
}

const copyTree = (srcRoot, destRoot, isExcluded, relDir = '') => {
  for (const entry of readdirSync(join(srcRoot, relDir), { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in runtime source: ${rel}`)
    if (isExcluded(rel, entry.isDirectory())) continue
    if (entry.isDirectory()) copyTree(srcRoot, destRoot, isExcluded, rel)
    else if (entry.isFile()) copyFilePreservingMode(join(srcRoot, rel), join(destRoot, rel))
  }
}

const listJsFiles = (dir) => {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return listJsFiles(full)
    return entry.isFile() && entry.name.endsWith('.js') ? [full] : []
  })
}

const walkTree = (root) => {
  const files = []
  const symlinks = []
  const stack = existsSync(root) ? [root] : []
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) symlinks.push(full)
      else if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  return { files, symlinks }
}

const resolvePackageDir = (repoRoot, name) => {
  const pkgJson = join(repoRoot, 'node_modules', ...name.split('/'), 'package.json')
  if (!existsSync(pkgJson)) throw new Error(`Missing runtime dependency: ${name}`)
  return dirname(realpathSync(pkgJson))
}

const resolvePtyPlatformDir = (repoRoot, target) => {
  const name = platformPackageName(target)
  const ptyPkgJson = realpathSync(
    join(repoRoot, 'node_modules', '@lydell', 'node-pty', 'package.json')
  )
  const req = createRequire(ptyPkgJson)
  try {
    return dirname(realpathSync(req.resolve(`${name}/package.json`)))
  } catch {
    // @lydell/node-pty-<platform>-<arch> exports only "./lib/index.js", so resolving
    // <name>/package.json throws ERR_PACKAGE_PATH_NOT_EXPORTED; scan the pnpm store instead.
  }
  const wantedVersion = req('./package.json').optionalDependencies?.[name]
  const prefix = `@lydell+node-pty-${target.id}@`
  const shortName = `node-pty-${target.id}`
  const pnpmDir = join(repoRoot, 'node_modules', '.pnpm')
  const candidates = (existsSync(pnpmDir) ? readdirSync(pnpmDir) : [])
    .filter((entry) => entry.startsWith(prefix))
    .sort((a, b) => {
      if (a === `${prefix}${wantedVersion}`) return -1
      if (b === `${prefix}${wantedVersion}`) return 1
      return b.localeCompare(a)
    })
  for (const entry of candidates) {
    const dir = join(pnpmDir, entry, 'node_modules', '@lydell', shortName)
    if (existsSync(join(dir, 'package.json'))) return realpathSync(dir)
  }
  throw new Error(`Missing platform PTY package ${name} for target ${target.id}`)
}

const probeNodeVersion = (nodeBin) => {
  const raw = execFileSync(nodeBin, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  }).trim()
  const major = Number.parseInt(raw.split('.')[0] ?? '', 10)
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new Error(`Bundled Node must be >= ${MIN_NODE_MAJOR}, got "${raw}" from ${nodeBin}`)
  }
  return raw
}

const assertBuildInputs = (repoRoot) => {
  const entries = ['out/main/kernel/index.js', 'out/main/cli/studio.js']
  const chunks = listJsFiles(join(repoRoot, 'out', 'main', 'chunks'))
  const missing = entries.filter((rel) => !existsSync(join(repoRoot, rel)))
  if (chunks.length === 0) missing.push('out/main/chunks/*.js (missing or empty)')
  if (missing.length > 0) {
    throw new Error(
      `Missing build output (run \`pnpm build\` first):\n  - ${missing.join('\n  - ')}`
    )
  }
  return { entries, chunks }
}

const stageBuildOutput = (repoRoot, runtimeDir, { entries, chunks }) => {
  for (const rel of entries) {
    copyFilePreservingMode(join(repoRoot, rel), join(runtimeDir, rel))
  }
  for (const chunk of chunks) {
    copyFilePreservingMode(chunk, join(runtimeDir, relative(repoRoot, chunk)))
  }
}

const stageNodeModules = (repoRoot, runtimeDir, target) => {
  const sources = new Map(BASE_PACKAGES.map((name) => [name, resolvePackageDir(repoRoot, name)]))
  const platformName = platformPackageName(target)
  sources.set(platformName, resolvePtyPlatformDir(repoRoot, target))
  for (const [name, srcDir] of sources) {
    const destDir = join(runtimeDir, 'node_modules', ...name.split('/'))
    copyTree(srcDir, destDir, isExcludedPackageEntry)
  }
}

const stageStaticAssets = (repoRoot, runtimeDir, channel) => {
  const files = [
    'package.json',
    'resources/icon.png',
    'resources/icon.icns',
    'resources/icon.ico',
    ...(channel === 'beta'
      ? ['resources/icon-beta.png', 'resources/icon-beta.icns', 'resources/icon-beta.ico']
      : []),
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ]
  for (const rel of files) {
    const src = join(repoRoot, rel)
    if (!existsSync(src)) throw new Error(`Missing runtime resource: ${rel}`)
    copyFilePreservingMode(src, join(runtimeDir, rel))
  }
  copyTree(
    join(repoRoot, 'skills', 'agent-studio'),
    join(runtimeDir, 'skills', 'agent-studio'),
    (rel, isDir) => !isDir && basename(rel) === '.DS_Store'
  )
}

// Voice model files land in `runtime/voice/sensevoice/` (pinned, SHA-256-verified; see
// scripts/fetch-voice-model.mjs). On Windows the linked sherpa-onnx/onnxruntime DLLs are
// staged flat into `.tauri-staging/voice-dlls/`; package-tauri.mjs maps them beside
// agent-studio.exe for NSIS and the portable zip (Windows resolves DLLs from the exe
// directory). Staging is skipped unless the cache exists; AGENT_STUDIO_REQUIRE_VOICE=1
// turns a missing cache into a hard packaging error.
const stageVoiceModel = (repoRoot, runtimeDir, target, env) => {
  const sensevoiceDir = join(repoRoot, '.voice-model', 'sensevoice')
  if (!existsSync(sensevoiceDir)) {
    if (env.AGENT_STUDIO_REQUIRE_VOICE?.trim() === '1') {
      throw new Error('Voice model cache missing (run `node scripts/fetch-voice-model.mjs` first)')
    }
    return false
  }
  for (const file of SENSEVOICE_FILES) {
    const { path, state } = cachedFileState(sensevoiceDir, file)
    if (state !== 'ok') {
      throw new Error(
        `Voice model cache corrupt: ${file.name} (${state}); re-run scripts/fetch-voice-model.mjs`
      )
    }
    copyFilePreservingMode(path, join(runtimeDir, 'voice', 'sensevoice', file.name))
  }
  if (target.platform === 'win32') {
    const dllDir = join(repoRoot, '.voice-model', 'sherpa-onnx', 'win-x64-dll')
    for (const file of WINDOWS_VOICE_DLLS) {
      const { path, state } = cachedFileState(dllDir, file)
      if (state !== 'ok') {
        throw new Error(
          `Voice DLL cache corrupt: ${file.name} (${state}); re-run scripts/fetch-voice-model.mjs --all`
        )
      }
      copyFilePreservingMode(path, join(repoRoot, '.tauri-staging', 'voice-dlls', file.name))
    }
  }
  return true
}

const stageBundledNode = (runtimeDir, target, env) => {
  const configured = env.AGENT_STUDIO_BUNDLE_NODE_BIN?.trim()
  const sourceBin = realpathSync(configured || process.execPath)
  const nodeVersion = probeNodeVersion(sourceBin)
  // Official Windows archives put LICENSE next to node.exe, Unix archives use bin/node.
  const licenseSrc =
    target.platform === 'win32'
      ? join(dirname(sourceBin), 'LICENSE')
      : resolve(dirname(sourceBin), '..', 'LICENSE')
  if (!existsSync(licenseSrc)) throw new Error(`Missing Node LICENSE: ${licenseSrc}`)
  const destBin = join(runtimeDir, 'node', 'bin', nodeBinaryName(target))
  copyFilePreservingMode(sourceBin, destBin)
  chmodSync(destBin, 0o755)
  copyFilePreservingMode(licenseSrc, join(runtimeDir, 'node', 'LICENSE'))
  return nodeVersion
}

const readStagedNodeVersion = (runtimeDir, target) => {
  const nodeBin = join(runtimeDir, 'node', 'bin', nodeBinaryName(target))
  if (!existsSync(nodeBin) || target.id !== `${process.platform}-${process.arch}`) return null
  try {
    return probeNodeVersion(nodeBin)
  } catch {
    return null
  }
}

const checkMode = (path, label, expected) => {
  if (process.platform === 'win32') return []
  const actual = statSync(path).mode & 0o777
  return actual === expected
    ? []
    : [`${label} mode is 0${actual.toString(8)}, expected 0${expected.toString(8)}`]
}

const checkRequiredItems = (runtimeDir, channel, target) => {
  const violations = requiredRuntimePaths(channel, target)
    .filter((rel) => !existsSync(join(runtimeDir, rel)))
    .map((rel) => `missing ${rel}`)
  if (listJsFiles(join(runtimeDir, 'out', 'main', 'chunks')).length === 0) {
    violations.push('missing out/main/chunks/*.js')
  }
  if (walkTree(join(runtimeDir, 'skills', 'agent-studio')).files.length === 0) {
    violations.push('missing skills/agent-studio/**')
  }
  const pkgPath = join(runtimeDir, 'package.json')
  if (existsSync(pkgPath) && JSON.parse(readFileSync(pkgPath, 'utf8')).type !== 'module') {
    violations.push('package.json must keep "type": "module"')
  }
  return violations
}

const checkBundledBinaries = (runtimeDir, target, bundleNode) => {
  const violations = []
  if (bundleNode) {
    const nodeDir = join(runtimeDir, 'node')
    const nodeBin = join(nodeDir, 'bin', nodeBinaryName(target))
    if (!existsSync(nodeBin)) violations.push(`missing node/bin/${nodeBinaryName(target)}`)
    else violations.push(...checkMode(nodeBin, 'node binary', 0o755))
    if (!existsSync(join(nodeDir, 'LICENSE'))) violations.push('missing node/LICENSE')
    const nodeEntries = existsSync(nodeDir) ? readdirSync(nodeDir).sort() : []
    const binEntries = existsSync(dirname(nodeBin)) ? readdirSync(dirname(nodeBin)) : []
    if (
      nodeEntries.join(',') !== 'LICENSE,bin' ||
      binEntries.join(',') !== nodeBinaryName(target)
    ) {
      violations.push('node/ must contain only LICENSE and bin/<node>')
    }
  }
  const prebuildDir = join(
    runtimeDir,
    'node_modules',
    platformPackageName(target),
    'prebuilds',
    target.id
  )
  if (target.platform === 'win32') {
    for (const name of [
      'conpty.node',
      'conpty_console_list.node',
      'conpty/conpty.dll',
      'conpty/OpenConsole.exe',
    ]) {
      if (!existsSync(join(prebuildDir, name))) violations.push(`missing prebuilt ${name}`)
    }
    return violations
  }
  const helper = join(prebuildDir, 'spawn-helper')
  if (!existsSync(helper)) violations.push('missing spawn-helper')
  else violations.push(...checkMode(helper, 'spawn-helper', 0o755))
  return violations
}

const checkNodeModulesSet = (runtimeDir, target) => {
  const nmDir = join(runtimeDir, 'node_modules')
  const roots = existsSync(nmDir) ? readdirSync(nmDir) : []
  const violations = roots
    .filter((entry) => !ALLOWED_NODE_MODULES_ROOTS.has(entry))
    .map((entry) => `unexpected node_modules/${entry}`)
  const found = roots.flatMap((entry) =>
    entry.startsWith('@')
      ? readdirSync(join(nmDir, entry)).map((child) => `${entry}/${child}`)
      : [entry]
  )
  const expected = [...BASE_PACKAGES, platformPackageName(target)].sort()
  const actual = [...found].sort()
  if (actual.join('\n') !== expected.join('\n')) {
    violations.push(`node_modules package set mismatch: expected [${expected}], got [${actual}]`)
  }
  return violations
}

const checkElectronImports = (runtimeDir) => {
  const bundles = [
    join(runtimeDir, 'out', 'main', 'kernel', 'index.js'),
    join(runtimeDir, 'out', 'main', 'cli', 'studio.js'),
    ...listJsFiles(join(runtimeDir, 'out', 'main', 'chunks')),
  ].filter((file) => existsSync(file))
  return bundles.flatMap((file) => {
    const match = readFileSync(file, 'utf8').match(ELECTRON_IMPORT_RE)
    return match ? [`electron import in ${relative(runtimeDir, file)} -> ${match[0]}`] : []
  })
}

export const verifyRuntime = ({ runtimeDir, channel, target, bundleNode }) => {
  if (!existsSync(runtimeDir)) throw new Error(`Staged runtime not found: ${runtimeDir}`)
  const { files, symlinks } = walkTree(runtimeDir)
  const mapFiles = files.filter((file) => file.endsWith('.map'))
  const forbidden = ['out/main/index.js', 'out/preload'].filter((rel) =>
    existsSync(join(runtimeDir, rel))
  )
  const violations = [
    ...checkRequiredItems(runtimeDir, channel, target),
    ...checkBundledBinaries(runtimeDir, target, bundleNode),
    ...checkNodeModulesSet(runtimeDir, target),
    ...checkElectronImports(runtimeDir),
    ...symlinks.map((link) => `symlink not allowed: ${relative(runtimeDir, link)}`),
    ...mapFiles.map((file) => `source map not allowed: ${relative(runtimeDir, file)}`),
    ...forbidden.map((rel) => `forbidden Electron output staged: ${rel}`),
  ]
  if (violations.length > 0) {
    throw new Error(`Tauri runtime check failed:\n  - ${violations.join('\n  - ')}`)
  }
  const bytes = files.reduce((total, file) => total + statSync(file).size, 0)
  return { files: files.length, bytes }
}

export const stageRuntime = ({
  repoRoot = REPO_ROOT,
  channel = resolveChannel(),
  target = resolveTarget(),
  bundleNode = true,
  checkOnly = false,
  env = process.env,
} = {}) => {
  let runtimeDir = join(repoRoot, '.tauri-staging', 'runtime')
  let nodeVersion = null
  let voiceStaged = false
  if (!checkOnly) {
    const buildInputs = assertBuildInputs(repoRoot)
    runtimeDir = cleanRuntimeDir(repoRoot)
    stageBuildOutput(repoRoot, runtimeDir, buildInputs)
    stageNodeModules(repoRoot, runtimeDir, target)
    stageStaticAssets(repoRoot, runtimeDir, channel)
    if (bundleNode) nodeVersion = stageBundledNode(runtimeDir, target, env)
    voiceStaged = stageVoiceModel(repoRoot, runtimeDir, target, env)
  }
  const { files, bytes } = verifyRuntime({ runtimeDir, channel, target, bundleNode })
  if (checkOnly && bundleNode) nodeVersion = readStagedNodeVersion(runtimeDir, target)
  return {
    channel,
    target: target.id,
    files,
    bytes,
    nodeBundled: bundleNode,
    nodeVersion,
    voiceStaged,
  }
}

const isMainModule = () =>
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

const main = () => {
  const options = parseArgs(process.argv.slice(2))
  const summary = stageRuntime({
    channel: resolveChannel(process.env),
    target: resolveTarget(process.env),
    bundleNode: shouldBundleNode(options, process.env),
    checkOnly: options.check,
    env: process.env,
  })
  console.log(JSON.stringify(summary))
}

if (isMainModule()) {
  try {
    main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
