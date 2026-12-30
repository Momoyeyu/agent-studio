#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
// Fetches the pinned offline-voice-input artifacts into the gitignored .voice-model/ cache:
//   - SenseVoiceSmall sherpa-onnx int8 model + tokens + MODEL_LICENSE.md (Hugging Face)
//   - Silero VAD v5 ONNX model + SILERO_VAD_LICENSE.md (Hugging Face)
//   - sherpa-onnx v2.0.4 prebuilt archives per target (GitHub release)
// Everything is pinned by revision/URL + byte size + SHA-256. Downloads are idempotent (a
// cache hit with a matching SHA-256 skips the network) and any mismatch fails loudly.
//
// The macOS static archive embeds 2172 "/Users/runner/work/..." build paths that survive
// strip and would trip package-tauri.mjs's forbidden-needle scan of the final binary, so the
// .a files are patched with a byte-length-preserving replacement and repacked. Point cargo at
// the result with: export "$(node scripts/fetch-voice-model.mjs --print-env)"
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Pinned Hugging Face revisions (commit hashes), never moving refs like "main".
const HF_SOURCES = {
  weights: {
    repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
    revision: '2365baeacb507f821a0c8120fcee3d484dba7a07',
  },
  license: {
    repo: 'FunAudioLLM/SenseVoiceSmall',
    revision: '9958dae7b381e725e8169610baa031a812073ca0',
  },
  vad: {
    repo: 'csukuangfj/vad',
    revision: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc',
  },
  vadLicense: {
    repo: 'onnx-community/silero-vad',
    revision: 'e71cae966052b992a7eca6b17738916ce0eca4ec',
  },
}
const SHERPA_RELEASE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4'
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000

export const VOICE_MODEL_DIR = join(REPO_ROOT, '.voice-model')
export const SENSEVOICE_DIR = join(VOICE_MODEL_DIR, 'sensevoice')
export const SHERPA_DIR = join(VOICE_MODEL_DIR, 'sherpa-onnx')
export const SHERPA_PRISTINE_DIR = join(SHERPA_DIR, 'pristine')
export const SHERPA_PATCHED_DIR = join(SHERPA_DIR, 'patched')
export const WINDOWS_DLL_DIR = join(SHERPA_DIR, 'win-x64-dll')

export const SENSEVOICE_FILES = [
  {
    name: 'model.int8.onnx',
    from: 'weights',
    bytes: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  },
  {
    name: 'tokens.txt',
    from: 'weights',
    bytes: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  },
  {
    name: 'MODEL_LICENSE.md',
    from: 'license',
    bytes: 9525,
    sha256: '43e61671aac902b3b60ca4f86f66c0e2b682f1326140ff3a7a7f602b184d8f91',
  },
  {
    name: 'silero_vad.onnx',
    remoteName: 'silero_vad_v5.onnx',
    from: 'vad',
    bytes: 2313101,
    sha256: '6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396',
  },
  {
    name: 'SILERO_VAD_LICENSE.md',
    remoteName: 'LICENSE',
    from: 'vadLicense',
    bytes: 1075,
    sha256: '2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b',
  },
]

export const SHERPA_ARCHIVES = [
  {
    target: 'darwin-arm64',
    name: 'sherpa-onnx-v2.0.4-osx-arm64-static-lib.tar.bz2',
    bytes: 23021987,
    sha256: '9ad41dac6b0dec78a6750a494eb596c9eadce91e0f232bfe1b361b1ced7cd25e',
    patchPaths: true,
  },
  {
    target: 'win32-x64',
    name: 'sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-lib.tar.bz2',
    bytes: 8720908,
    sha256: '895a0160132486804490370626028fc97eac9c2fa3fcf6284b838ebbe4d15050',
    patchPaths: false,
  },
]

// DLLs the Windows build links at runtime; sherpa-onnx-cxx-api.dll is deliberately excluded
// (Rust links the C API only).
export const WINDOWS_VOICE_DLLS = [
  {
    name: 'onnxruntime.dll',
    bytes: 17799168,
    sha256: '7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25',
  },
  {
    name: 'sherpa-onnx-c-api.dll',
    bytes: 5864960,
    sha256: '31e8f5556639c8688dee865499f7684f40751bf4b7ffbc506bfdd5d1181991e4',
  },
  {
    name: 'onnxruntime_providers_shared.dll',
    bytes: 104960,
    sha256: '551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d',
  },
]

// Byte-length-preserving path rewrite for the macOS static libs (both are exactly 19 bytes).
export const PATCH_FROM = '/Users/runner/work/'
export const PATCH_TO = '/build/sherpa-onnx/'
const FORBIDDEN_NEEDLE = '/Users/'

export const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

export const cachedFileState = (dir, file) => {
  const path = join(dir, file.name)
  if (!existsSync(path)) return { path, state: 'missing' }
  const bytes = statSync(path).size
  if (bytes !== file.bytes) {
    return { path, state: `size mismatch (${bytes} != ${file.bytes})` }
  }
  return sha256File(path) === file.sha256
    ? { path, state: 'ok' }
    : { path, state: 'sha256 mismatch' }
}

export const replaceAllBytes = (input, from, to) => {
  const fromBuf = Buffer.from(from, 'utf8')
  const toBuf = Buffer.from(to, 'utf8')
  if (fromBuf.length === 0) throw new Error('replaceAllBytes: empty search pattern')
  if (fromBuf.length !== toBuf.length) {
    throw new Error(
      `replaceAllBytes: length mismatch (${fromBuf.length} != ${toBuf.length}); the replacement must preserve byte length`
    )
  }
  const parts = []
  let count = 0
  let cursor = 0
  let hit = input.indexOf(fromBuf, cursor)
  while (hit !== -1) {
    parts.push(input.subarray(cursor, hit), toBuf)
    count += 1
    cursor = hit + fromBuf.length
    hit = input.indexOf(fromBuf, cursor)
  }
  if (count === 0) return { buffer: input, count: 0 }
  parts.push(input.subarray(cursor))
  const buffer = Buffer.concat(parts)
  if (buffer.length !== input.length) {
    throw new Error(`replaceAllBytes: output length changed (${input.length} -> ${buffer.length})`)
  }
  return { buffer, count }
}

const walkFiles = (root) => {
  const files = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  return files
}

// Rewrites PATCH_FROM -> PATCH_TO in every file under root, then asserts no forbidden
// needle remains anywhere in the tree. Returns replacement statistics.
export const patchTreePaths = (
  root,
  { from = PATCH_FROM, to = PATCH_TO, forbid = FORBIDDEN_NEEDLE } = {}
) => {
  let filesPatched = 0
  let replacements = 0
  const files = walkFiles(root)
  for (const file of files) {
    const { buffer, count } = replaceAllBytes(readFileSync(file), from, to)
    if (count > 0) {
      writeFileSync(file, buffer)
      filesPatched += 1
      replacements += count
    }
  }
  const violations = files.filter((file) => readFileSync(file).includes(forbid))
  if (violations.length > 0) {
    throw new Error(
      `Forbidden "${forbid}" remains in ${violations.length} file(s): ${violations.join(', ')}`
    )
  }
  return { filesPatched, replacements, filesScanned: files.length }
}

const archiveStem = (name) => name.replace(/\.tar\.bz2$/, '')

const extractArchive = (archivePath, destDir) => {
  mkdirSync(destDir, { recursive: true })
  execFileSync('tar', ['-xjf', archivePath, '-C', destDir], { stdio: 'pipe' })
}

const repackArchive = (sourceDir, stem, outPath) => {
  const tmp = `${outPath}.partial`
  execFileSync('tar', ['-cjf', tmp, '-C', sourceDir, stem], { stdio: 'pipe' })
  renameSync(tmp, outPath)
}

// Extracts a patched archive into a scratch dir and proves it is clean.
export const verifyPatchedArchive = (patchedPath, scratchDir) => {
  rmSync(scratchDir, { recursive: true, force: true })
  extractArchive(patchedPath, scratchDir)
  try {
    const files = walkFiles(scratchDir)
    if (files.length === 0) throw new Error(`Patched archive extracted empty: ${patchedPath}`)
    const violations = files.filter((file) => readFileSync(file).includes(FORBIDDEN_NEEDLE))
    if (violations.length > 0) {
      throw new Error(
        `Patched archive still contains "${FORBIDDEN_NEEDLE}": ${violations.join(', ')}`
      )
    }
    return { filesScanned: files.length }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

const downloadTo = async (url, file, destDir) => {
  const partial = join(destDir, `${file.name}.partial`)
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  })
  if (!response.ok || !response.body) {
    throw new Error(
      `Download failed for ${file.name}: HTTP ${response.status} ${response.statusText}`
    )
  }
  mkdirSync(destDir, { recursive: true })
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial))
  const bytes = statSync(partial).size
  if (bytes !== file.bytes) {
    rmSync(partial, { force: true })
    throw new Error(`Downloaded ${file.name} has ${bytes} bytes, expected ${file.bytes}`)
  }
  const sha256 = sha256File(partial)
  if (sha256 !== file.sha256) {
    rmSync(partial, { force: true })
    throw new Error(`SHA-256 mismatch for ${file.name}: got ${sha256}, expected ${file.sha256}`)
  }
  renameSync(partial, join(destDir, file.name))
}

export const voiceFileUrl = (file) => {
  const source = HF_SOURCES[file.from]
  return `https://huggingface.co/${source.repo}/resolve/${source.revision}/${file.remoteName ?? file.name}`
}

export const ensurePinnedFiles = async (files, destDir, urlOf, { checkOnly }) => {
  const results = []
  for (const file of files) {
    const cached = cachedFileState(destDir, file)
    if (cached.state === 'ok') {
      results.push({ file: file.name, state: 'cached' })
      continue
    }
    if (checkOnly) {
      results.push({ file: file.name, state: cached.state })
      continue
    }
    if (cached.state !== 'missing') rmSync(cached.path, { force: true })
    await downloadTo(urlOf(file), file, destDir)
    results.push({ file: file.name, state: 'downloaded' })
  }
  return results
}

const hostTarget = () => `${process.platform}-${process.arch}`

export const archivesForTargets = (all) =>
  all ? SHERPA_ARCHIVES : SHERPA_ARCHIVES.filter((archive) => archive.target === hostTarget())

const extractWindowsDlls = (archive, scratchDir) => {
  const ready = WINDOWS_VOICE_DLLS.every(
    (file) => cachedFileState(WINDOWS_DLL_DIR, file).state === 'ok'
  )
  if (ready) return { state: 'cached', dlls: WINDOWS_VOICE_DLLS.length }
  rmSync(scratchDir, { recursive: true, force: true })
  extractArchive(join(SHERPA_PRISTINE_DIR, archive.name), scratchDir)
  try {
    const libDir = join(scratchDir, archiveStem(archive.name), 'lib')
    mkdirSync(WINDOWS_DLL_DIR, { recursive: true })
    for (const file of WINDOWS_VOICE_DLLS) {
      copyFileSync(join(libDir, file.name), join(WINDOWS_DLL_DIR, file.name))
      const state = cachedFileState(WINDOWS_DLL_DIR, file)
      if (state.state !== 'ok') {
        throw new Error(`Extracted ${file.name} failed pin verification (${state.state})`)
      }
    }
    return { state: 'extracted', dlls: WINDOWS_VOICE_DLLS.length }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
}

const buildPatchedArchive = (archive, scratchDir) => {
  const patchedPath = join(SHERPA_PATCHED_DIR, archive.name)
  rmSync(scratchDir, { recursive: true, force: true })
  extractArchive(join(SHERPA_PRISTINE_DIR, archive.name), scratchDir)
  const stats = patchTreePaths(scratchDir)
  if (stats.replacements === 0) {
    throw new Error(`Expected "${PATCH_FROM}" occurrences in ${archive.name}, found none`)
  }
  mkdirSync(SHERPA_PATCHED_DIR, { recursive: true })
  repackArchive(scratchDir, archiveStem(archive.name), patchedPath)
  rmSync(scratchDir, { recursive: true, force: true })
  return stats
}

const ensureSherpaArchive = async (archive, { checkOnly }) => {
  const pristine = await ensurePinnedFiles(
    [archive],
    SHERPA_PRISTINE_DIR,
    () => `${SHERPA_RELEASE_URL}/${archive.name}`,
    {
      checkOnly,
    }
  )
  const result = { archive: archive.name, pristine: pristine[0].state }
  if (checkOnly || (pristine[0].state !== 'cached' && pristine[0].state !== 'downloaded')) {
    return result
  }
  const patchedPath = join(SHERPA_PATCHED_DIR, archive.name)
  if (archive.target === 'win32-x64') {
    result.dlls = extractWindowsDlls(archive, join(SHERPA_DIR, '.extract-win'))
  }
  if (!archive.patchPaths) {
    if (!existsSync(patchedPath) || sha256File(patchedPath) !== archive.sha256) {
      mkdirSync(SHERPA_PATCHED_DIR, { recursive: true })
      copyFileSync(join(SHERPA_PRISTINE_DIR, archive.name), patchedPath)
    }
    result.patched = 'copied (no patch needed)'
    return result
  }
  if (existsSync(patchedPath)) {
    verifyPatchedArchive(patchedPath, join(SHERPA_DIR, '.verify'))
    result.patched = 'verified (cached)'
    return result
  }
  const stats = buildPatchedArchive(archive, join(SHERPA_DIR, '.patchwork'))
  verifyPatchedArchive(patchedPath, join(SHERPA_DIR, '.verify'))
  result.patched = `patched ${stats.replacements} paths in ${stats.filesPatched} files, verified clean`
  return result
}

const isMainModule = () =>
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

const main = async () => {
  const args = process.argv.slice(2)
  const checkOnly = args.includes('--check')
  const all = args.includes('--all')
  const printEnv = args.includes('--print-env')
  if (printEnv) {
    const archives = archivesForTargets(all)
    const missing = archives.filter(
      (archive) => !existsSync(join(SHERPA_PATCHED_DIR, archive.name))
    )
    if (missing.length > 0) {
      throw new Error(
        `Patched archives missing: ${missing.map((archive) => archive.name).join(', ')}. Run \`node scripts/fetch-voice-model.mjs${all ? ' --all' : ''}\` first.`
      )
    }
    console.log(`SHERPA_ONNX_ARCHIVE_DIR=${SHERPA_PATCHED_DIR}`)
    return
  }
  const results = []
  results.push(
    ...(await ensurePinnedFiles(SENSEVOICE_FILES, SENSEVOICE_DIR, voiceFileUrl, { checkOnly }))
  )
  const archives = archivesForTargets(all)
  if (archives.length === 0) {
    results.push({ file: 'sherpa-onnx archive', state: `skipped (no pin for ${hostTarget()})` })
  }
  for (const archive of archives) {
    results.push(await ensureSherpaArchive(archive, { checkOnly }))
  }
  console.log(JSON.stringify({ dir: VOICE_MODEL_DIR, checkOnly, results }, null, 2))
  const failed = results.filter((entry) =>
    [entry.state, entry.pristine].some(
      (state) =>
        typeof state === 'string' &&
        !['cached', 'downloaded', 'ok'].includes(state) &&
        !state.startsWith('skipped')
    )
  )
  if (failed.length > 0) {
    throw new Error(`Voice artifact cache incomplete: ${JSON.stringify(failed)}`)
  }
  if (!checkOnly) {
    console.log(
      `SHERPA_ONNX_ARCHIVE_DIR ready: export "$(node scripts/fetch-voice-model.mjs --print-env)"`
    )
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
