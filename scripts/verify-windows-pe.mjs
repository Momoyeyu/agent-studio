#!/usr/bin/env node
// Shared Windows PE import verification (used by scripts/package-tauri.mjs) + standalone read-only
// check/dump CLI that runs on any OS (never loads/executes PE files):
//   node scripts/verify-windows-pe.mjs [--dynamic-crt] [--allow-webview2-loader] [--json] \
//     [--release-dir DIR [--staging-runtime DIR]] <file.exe|file.dll>...
// Scope: verifies our built exe + shipped loader DLL strictly, and rejects staged speech/provider
// DLLs. Prebuilt third-party inputs are intentionally excluded from the strict allowlist (below).
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PeParseError } from './pe-imports.mjs'
import {
  assertWindowsPeImports,
  formatWindowsPeVerdict,
  isForbiddenNativeVoiceDll,
  normalizeDllName,
  WINDOWS_WEBVIEW2_LOADER_DLL,
} from './windows-pe-policy.mjs'

const DEFAULT_EXE_NAME = 'agent-studio.exe'
const WALK_LIMITS = Object.freeze({ MAX_DIRS: 512, MAX_FILES: 8192 })

export const EXCLUDED_PREBUILT_INPUTS = Object.freeze([
  {
    name: 'runtime/node/bin/node.exe',
    reason:
      'official Node.js distribution staged at build time (not built here); runs in its own process and legitimately links OS/CRT DLLs',
  },
  {
    name: 'runtime/node_modules/@lydell/node-pty-*/prebuilds/** (conpty/conpty.dll, OpenConsole.exe, *.node)',
    reason:
      'pnpm-lockfile-pinned prebuilt PTY/ConPTY binaries loaded by the bundled Node process, never linked into agent-studio.exe',
  },
  {
    name: 'NSIS setup executable (*-setup.exe)',
    reason:
      'Tauri-generated installer stub assembled from the already-verified app binary and staged runtime; verified on Windows via install/launch smoke',
  },
])

export const verifyWindowsPeFile = (filePath, options = {}) => {
  if (!existsSync(filePath)) throw new Error(`Windows PE artifact missing: ${filePath}`)
  const buffer = readFileSync(filePath)
  const { parsed, verdict } = assertWindowsPeImports(buffer, {
    label: basename(filePath),
    ...options,
  })
  return {
    file: filePath,
    format: parsed.format,
    machine: parsed.machine,
    imports: parsed.imports,
    dlls: verdict.dlls,
    report: formatWindowsPeVerdict(parsed, verdict, basename(filePath)),
  }
}

export const findForbiddenStagedDlls = (rootDir) => {
  if (!existsSync(rootDir)) return []
  const offenders = []
  const stack = [rootDir]
  let dirsSeen = 0
  let filesSeen = 0
  while (stack.length > 0) {
    dirsSeen += 1
    if (dirsSeen > WALK_LIMITS.MAX_DIRS) {
      throw new Error(`staged runtime walk exceeded ${WALK_LIMITS.MAX_DIRS} directories`)
    }
    const dir = stack.pop()
    if (lstatSync(dir).isSymbolicLink()) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      filesSeen += 1
      if (filesSeen > WALK_LIMITS.MAX_FILES) {
        throw new Error(`staged runtime walk exceeded ${WALK_LIMITS.MAX_FILES} files`)
      }
      if (/\.dll$/i.test(entry.name) && isForbiddenNativeVoiceDll(normalizeDllName(entry.name))) {
        offenders.push(full.slice(rootDir.length + 1))
      }
    }
  }
  return offenders.sort()
}

const listTopLevelDlls = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.dll$/i.test(entry.name))
        .map((entry) => entry.name)
    : []

export const verifyWindowsReleaseBinaries = ({
  releaseDir,
  stagingRuntimeDir = '',
  exeName = DEFAULT_EXE_NAME,
  crtStatic = true,
  webview2LoaderAllowed = false,
}) => {
  const policy = { crtStatic, webview2LoaderAllowed }
  const exePath = join(releaseDir, exeName)
  const shippedDlls = listTopLevelDlls(releaseDir)
  const forbiddenBesideExe = shippedDlls.filter((name) =>
    isForbiddenNativeVoiceDll(normalizeDllName(name))
  )
  if (forbiddenBesideExe.length > 0) {
    throw new Error(
      `Forbidden voice/runtime DLLs beside ${exeName} (statically linked): ${forbiddenBesideExe.join(', ')}`
    )
  }
  const loaderDll = shippedDlls.find(
    (name) => normalizeDllName(name) === WINDOWS_WEBVIEW2_LOADER_DLL
  )
  if (loaderDll && !webview2LoaderAllowed) {
    throw new Error(
      `${loaderDll} must not ship beside ${exeName} (MSVC links WebView2LoaderStatic)`
    )
  }
  const verified = [verifyWindowsPeFile(exePath, policy)]
  if (loaderDll) verified.push(verifyWindowsPeFile(join(releaseDir, loaderDll), policy))
  let stagedRuntimeChecked = false
  if (stagingRuntimeDir) {
    const offenders = findForbiddenStagedDlls(stagingRuntimeDir)
    if (offenders.length > 0) {
      throw new Error(
        `Forbidden voice/runtime DLLs staged under runtime (statically linked): ${offenders.join(', ')}`
      )
    }
    stagedRuntimeChecked = true
  }
  return {
    ok: true,
    policy,
    verified,
    stagedRuntimeChecked,
    excludedPrebuiltInputs: EXCLUDED_PREBUILT_INPUTS,
  }
}

const USAGE = `Usage: node scripts/verify-windows-pe.mjs [options] <file.exe|file.dll>...
Options:
  --release-dir <dir>      Verify release dir (<dir>/${DEFAULT_EXE_NAME} + shipped DLLs)
  --staging-runtime <dir>  Also scan staged runtime for forbidden voice/provider DLLs
  --dynamic-crt            Allow only in-box UCRT (VC++ redist & voice DLLs still fail)
  --allow-webview2-loader  Permit WebView2Loader.dll (non-MSVC/explicit mode only)
  --json                   Emit JSON verdict
  --help                   Show usage`

export const parseCliArgs = (argv) => {
  const opts = {
    files: [],
    releaseDir: '',
    stagingRuntimeDir: '',
    crtStatic: true,
    webview2LoaderAllowed: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--dynamic-crt') opts.crtStatic = false
    else if (arg === '--allow-webview2-loader') opts.webview2LoaderAllowed = true
    else if (arg === '--release-dir') opts.releaseDir = argv[++i] ?? ''
    else if (arg === '--staging-runtime') opts.stagingRuntimeDir = argv[++i] ?? ''
    else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
    else opts.files.push(resolve(arg))
  }
  if (!opts.help && opts.files.length === 0 && !opts.releaseDir) {
    throw new Error('missing PE file(s) or --release-dir')
  }
  return opts
}

const toJsonItem = (result) => ({
  file: result.file,
  format: result.format,
  machine: result.machine,
  imports: result.imports,
  dlls: result.dlls,
})

export const runCli = (argv) => {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`)
    return 2
  }
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  const policy = {
    crtStatic: opts.crtStatic,
    webview2LoaderAllowed: opts.webview2LoaderAllowed,
  }
  try {
    const results = opts.files.map((file) => verifyWindowsPeFile(file, policy))
    const releaseSummary = opts.releaseDir
      ? verifyWindowsReleaseBinaries({
          releaseDir: resolve(opts.releaseDir),
          stagingRuntimeDir: opts.stagingRuntimeDir ? resolve(opts.stagingRuntimeDir) : '',
          ...policy,
        })
      : null
    const all = [...results, ...(releaseSummary?.verified ?? [])]
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            policy,
            files: results.map(toJsonItem),
            ...(releaseSummary
              ? {
                  release: {
                    ok: true,
                    verified: releaseSummary.verified.map(toJsonItem),
                    stagedRuntimeChecked: releaseSummary.stagedRuntimeChecked,
                  },
                }
              : {}),
            excludedPrebuiltInputs: EXCLUDED_PREBUILT_INPUTS,
          },
          null,
          2
        )
      )
    } else {
      for (const item of all) console.log(item.report)
    }
    return 0
  } catch (err) {
    const payload = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof PeParseError ? { parseCode: err.code } : {}),
    }
    if (opts.json) console.log(JSON.stringify(payload, null, 2))
    else console.error(payload.error)
    return 1
  }
}

const isMainModule = () =>
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMainModule()) {
  process.exit(runCli(process.argv.slice(2)))
}
