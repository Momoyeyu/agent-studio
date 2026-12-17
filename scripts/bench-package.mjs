#!/usr/bin/env node
/**
 * Agent Studio Package Size Ruler (v0.6.2)
 *
 * Measures, without modifying the repo:
 *   - out/ total bytes (main, preload, renderer)
 *   - renderer JS / CSS bytes (raw + gzip) and largest chunks
 *   - production dependencies (pnpm list --prod) bytes, file count, and largest packages
 *   - electron-builder unpacked app bundle & Contents/Resources/app bytes and file count
 *     (built into an isolated temporary directory; no DMG / installer is produced)
 *
 * Usage:
 *   node scripts/bench-package.mjs --build --out baseline-package.json
 *   node scripts/bench-package.mjs --baseline baseline-package.json --out current-package.json
 */

import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { arch, cpus, hostname, platform, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { safeRmSync } from './safe-rm.mjs'

const require = createRequire(import.meta.url)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const runPnpm = (args, cwd = REPO_ROOT) => {
  if (platform() === 'win32') {
    const appDataNpm = join(process.env.APPDATA ?? '', 'npm', 'node_modules', 'pnpm', 'bin')
    const entry = [
      join(REPO_ROOT, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
      join(REPO_ROOT, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'),
      join(appDataNpm, 'pnpm.cjs'),
      join(appDataNpm, 'pnpm.mjs'),
    ].find((p) => existsSync(p))
    if (entry) return run(process.execPath, [entry, ...args], cwd)
    const comSpec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'
    return run(comSpec, ['/d', '/s', '/c', 'pnpm.cmd', ...args], cwd)
  }
  return run('pnpm', args, cwd)
}

const parseArgs = (argv) => {
  const out = {
    out: '',
    baseline: '',
    commit: '',
    build: false,
    skipPack: false,
    keepTemp: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    const val = argv[i + 1]
    if (key === '--out') {
      out.out = val
      i += 1
    } else if (key === '--baseline') {
      out.baseline = val
      i += 1
    } else if (key === '--commit') {
      out.commit = val
      i += 1
    } else if (key === '--build') out.build = true
    else if (key === '--skip-pack') out.skipPack = true
    else if (key === '--keep-temp') out.keepTemp = true
  }
  return out
}

const run = (cmd, args, cwd = REPO_ROOT) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

const walkFiles = (rootDir) => {
  const files = []
  if (!existsSync(rootDir)) return files
  const stack = [rootDir]
  const visited = new Set()
  while (stack.length > 0) {
    const dir = stack.pop()
    let realDir = dir
    try {
      realDir = realpathSync(dir)
    } catch {
      continue
    }
    if (visited.has(realDir)) continue
    visited.add(realDir)
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) stack.push(full)
      else if (st.isFile()) files.push({ path: full, bytes: st.size })
    }
  }
  return files
}

const summarizeFiles = (files) => ({
  bytes: files.reduce((sum, f) => sum + f.bytes, 0),
  files: files.length,
})

const gitInfo = (overrideCommit = '') => {
  try {
    const commit = overrideCommit || run('git', ['rev-parse', 'HEAD']).trim() || 'unknown'
    const dirty = overrideCommit ? false : run('git', ['status', '--porcelain']).trim().length > 0
    return { commit, dirty }
  } catch {
    return { commit: overrideCommit || 'unknown', dirty: false }
  }
}

const measureOut = () => {
  const outDir = join(REPO_ROOT, 'out')
  const rendererDir = join(outDir, 'renderer')
  const rendererFiles = walkFiles(rendererDir).map((f) => {
    const content = readFileSync(f.path)
    return {
      file: relative(rendererDir, f.path).replaceAll('\\', '/'),
      bytes: f.bytes,
      gzip_bytes: gzipSync(content, { level: 9 }).length,
    }
  })
  const byExt = (ext) => rendererFiles.filter((f) => f.file.endsWith(ext))
  const sumGzip = (items) => items.reduce((sum, f) => sum + f.gzip_bytes, 0)
  const js = byExt('.js')
  const css = byExt('.css')
  const largest = [...rendererFiles].sort((a, b) => b.bytes - a.bytes).slice(0, 10)
  return {
    total: summarizeFiles(walkFiles(outDir)),
    main: summarizeFiles(walkFiles(join(outDir, 'main'))),
    preload: summarizeFiles(walkFiles(join(outDir, 'preload'))),
    renderer: {
      total_bytes: rendererFiles.reduce((s, f) => s + f.bytes, 0),
      total_gzip_bytes: sumGzip(rendererFiles),
      js_bytes: js.reduce((s, f) => s + f.bytes, 0),
      js_gzip_bytes: sumGzip(js),
      js_files: js.length,
      css_bytes: css.reduce((s, f) => s + f.bytes, 0),
      css_gzip_bytes: sumGzip(css),
      css_files: css.length,
      largest_files: largest,
    },
  }
}

const collectPnpmProdPackages = (deps, seen) => {
  for (const [name, info] of Object.entries(deps ?? {})) {
    if (info?.path && existsSync(info.path)) {
      const real = realpathSync(info.path)
      if (!seen.has(real)) seen.set(real, name)
    }
    collectPnpmProdPackages(info?.dependencies, seen)
  }
}

const measureProdDependencies = () => {
  const raw = runPnpm(['list', '--prod', '--json', '--depth', 'Infinity'])
  const parsed = JSON.parse(raw)
  const seen = new Map()
  for (const project of Array.isArray(parsed) ? parsed : [parsed]) {
    collectPnpmProdPackages(project.dependencies, seen)
  }
  const packages = []
  for (const [pkgDir, name] of seen) {
    const { bytes, files } = summarizeFiles(walkFiles(pkgDir))
    packages.push({ name, bytes, files })
  }
  packages.sort((a, b) => b.bytes - a.bytes)
  return {
    bytes: packages.reduce((s, p) => s + p.bytes, 0),
    files: packages.reduce((s, p) => s + p.files, 0),
    package_count: packages.length,
    largest_packages: packages.slice(0, 15),
  }
}

const findPackagedResourcesDir = (distDir) => {
  const macSuffix = join('.app', 'Contents', 'Resources')
  const search = (dir, depth) => {
    if (depth > 5 || !existsSync(dir)) return null
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (full.endsWith(macSuffix)) return full
      if (
        entry.name === 'resources' &&
        (existsSync(join(full, 'app')) || existsSync(join(full, 'app.asar')))
      ) {
        return full
      }
      const nested = search(full, depth + 1)
      if (nested) return nested
    }
    return null
  }
  return search(distDir, 0)
}

const measurePackagedApp = () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'as-perf-v062-pkg-'))
  const distDir = join(tempRoot, 'dist')
  mkdirSync(distDir, { recursive: true })
  try {
    const targetFlag = { darwin: '--mac', win32: '--win' }[platform()] ?? '--linux'
    const archFlag = arch() === 'arm64' ? '--arm64' : '--x64'
    const builderCli = existsSync(
      join(REPO_ROOT, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
    )
      ? join(REPO_ROOT, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js')
      : require.resolve('electron-builder/out/cli/cli.js')
    const result = spawnSync(
      process.execPath,
      [
        builderCli,
        targetFlag,
        'dir',
        archFlag,
        '--config',
        join(REPO_ROOT, 'electron-builder.yml'),
        `-c.directories.output=${distDir}`,
        '-c.mac.identity=null',
      ],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
      }
    )
    if (result.status !== 0) {
      throw new Error(
        `electron-builder failed (${result.status}):\n${result.stderr}\n${result.stdout}`
      )
    }
    const resourcesDir = findPackagedResourcesDir(distDir)
    if (!resourcesDir) throw new Error(`Could not locate packaged resources dir in ${distDir}`)
    const appDir = join(resourcesDir, 'app')
    const asarPath = join(resourcesDir, 'app.asar')
    const asarUnpacked = join(resourcesDir, 'app.asar.unpacked')
    const hasAsar = existsSync(asarPath)
    const appFiles = hasAsar
      ? [{ path: asarPath, bytes: lstatSync(asarPath).size }, ...walkFiles(asarUnpacked)]
      : walkFiles(appDir)
    const appSummary = summarizeFiles(appFiles)
    const bundleSummary = summarizeFiles(walkFiles(distDir))
    const firstBundle = readdirSync(distDir)
      .map((name) => join(distDir, name))
      .find((p) => lstatSync(p).isDirectory())
    return {
      format: hasAsar ? 'asar' : 'directory',
      bundle_bytes: firstBundle
        ? summarizeFiles(walkFiles(firstBundle)).bytes
        : bundleSummary.bytes,
      bundle_files: firstBundle
        ? summarizeFiles(walkFiles(firstBundle)).files
        : bundleSummary.files,
      resources_app_bytes: appSummary.bytes,
      resources_app_files: appSummary.files,
      resources_app_out_bytes: summarizeFiles(walkFiles(join(appDir, 'out'))).bytes,
      resources_app_node_modules_bytes: summarizeFiles(walkFiles(join(appDir, 'node_modules')))
        .bytes,
      resources_app_node_modules_files: summarizeFiles(walkFiles(join(appDir, 'node_modules')))
        .files,
      resources_app_skills_bytes: summarizeFiles(walkFiles(join(appDir, 'skills'))).bytes,
      largest_app_entries: appFiles
        .map((f) => ({
          file: basename(f.path),
          rel: relative(resourcesDir, f.path),
          bytes: f.bytes,
        }))
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 10)
        .map(({ rel, bytes }) => ({ file: rel, bytes })),
    }
  } finally {
    if (!parseArgs(process.argv.slice(2)).keepTemp) {
      safeRmSync(tempRoot)
    }
  }
}

const flattenMetrics = (obj, prefix = '', acc = {}) => {
  for (const [key, val] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof val === 'number') acc[path] = val
    else if (val && typeof val === 'object' && !Array.isArray(val)) flattenMetrics(val, path, acc)
  }
  return acc
}

const main = async () => {
  if (platform() === 'win32' && process.cwd().startsWith('\\\\')) process.chdir(REPO_ROOT)
  const args = parseArgs(process.argv.slice(2))
  if (args.build || !existsSync(join(REPO_ROOT, 'out', 'main', 'index.js'))) {
    runPnpm(['build'])
  }
  const started = Date.now()
  const report = {
    measured_at: new Date().toISOString(),
    host: {
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? 'unknown',
    },
    git: gitInfo(args.commit),
    out: measureOut(),
    prod_node_modules: measureProdDependencies(),
    packaged: args.skipPack ? null : measurePackagedApp(),
    elapsed_ms: Date.now() - started,
  }
  if (args.baseline && existsSync(args.baseline)) {
    const base = flattenMetrics(JSON.parse(readFileSync(args.baseline, 'utf8')))
    const curr = flattenMetrics(report)
    report.vs_baseline = {}
    for (const [key, baseVal] of Object.entries(base)) {
      if (typeof curr[key] === 'number' && baseVal !== 0) {
        report.vs_baseline[key] = Number((curr[key] / baseVal).toFixed(4))
      }
    }
  }
  const json = `${JSON.stringify(report, null, 2)}\n`
  if (args.out) writeFileSync(args.out, json)
  const mb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`
  console.log(`out/: ${mb(report.out.total.bytes)} (${report.out.total.files} files)`)
  console.log(
    `renderer JS: ${mb(report.out.renderer.js_bytes)} raw / ${mb(report.out.renderer.js_gzip_bytes)} gzip`
  )
  console.log(
    `prod node_modules: ${mb(report.prod_node_modules.bytes)} (${report.prod_node_modules.files} files, ${report.prod_node_modules.package_count} pkgs)`
  )
  if (report.packaged) {
    console.log(
      `packaged resources/app (${report.packaged.format}): ${mb(report.packaged.resources_app_bytes)} (${report.packaged.resources_app_files} files); bundle: ${mb(report.packaged.bundle_bytes)}`
    )
  }
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
