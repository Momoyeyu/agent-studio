#!/usr/bin/env node
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extractPinnedArchiveMembers } from './asr-archive.mjs'
import {
  archiveStem,
  extractArchive,
  PATCH_FROM,
  patchTreePaths,
  repackArchive,
  verifyPatchedArchive,
} from './sherpa-path-patch.mjs'

export {
  PATCH_FROM,
  PATCH_TO,
  patchTreePaths,
  replaceAllBytes,
  verifyPatchedArchive,
} from './sherpa-path-patch.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HF_SOURCES = {
  vad: {
    repo: 'csukuangfj/vad',
    revision: 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc',
  },
  vadLicense: {
    repo: 'onnx-community/silero-vad',
    revision: 'e71cae966052b992a7eca6b17738916ce0eca4ec',
  },
}
// X-ASR (zh-en punct, Zipformer transducer int8): official k2-fsa sherpa-onnx release export ONLY
// (HF mirror exports are metric-equal but differ byte-for-byte — never mix sources).
// Training-data provenance caveat is disclosed in THIRD_PARTY_NOTICES.md.
export const X_ASR_PROVENANCE = Object.freeze({
  upstreamRepo: 'Gilgamesh-J/X-ASR',
  upstreamCommit: '838297cd47fed858e6cf72eaf5a52f948a3edd73',
  upstreamLicensePath: 'LICENSE',
  upstreamLicenseBlobSha: '261eeb9e9f8b2b4b0d119366dda99c6fd7d35c64',
  hfModelRepo: 'GilgameshWind/X-ASR-zh-en',
  hfRevision: '689ff18c584d29910da37b6fe904db0c1489c9d1',
  verifiedAt: '2026-12-31',
})
const SHERPA_RELEASE_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4'
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000

export const VOICE_MODEL_DIR = join(REPO_ROOT, '.voice-model')
export const ASR_SUBDIR = 'asr'
// Retired directory name, kept ONLY to detect & reject stale pre-swap staging layouts.
export const LEGACY_VOICE_SUBDIR = 'sensevoice'
export const ASR_DIR = join(VOICE_MODEL_DIR, ASR_SUBDIR)
export const X_ASR_ARCHIVE_DIR = join(VOICE_MODEL_DIR, 'xasr')
export const SHERPA_DIR = join(VOICE_MODEL_DIR, 'sherpa-onnx')
export const SHERPA_PRISTINE_DIR = join(SHERPA_DIR, 'pristine')
export const SHERPA_PATCHED_DIR = join(SHERPA_DIR, 'patched')

const X_ASR_STEM = 'sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03'
export const X_ASR_ARCHIVE = Object.freeze({
  name: `${X_ASR_STEM}.tar.bz2`,
  stem: X_ASR_STEM,
  releaseTag: 'asr-models',
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${X_ASR_STEM}.tar.bz2`,
  bytes: 136396739,
  sha256: '5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224',
})

// Flat contract staged into runtime/voice/asr/ (matches Rust resource subdir ["runtime","voice","asr"]).
export const ASR_FILES = Object.freeze([
  {
    name: 'encoder.int8.onnx',
    from: 'xasrArchive',
    archiveMember: 'encoder-epoch-99-avg-1.int8.onnx',
    bytes: 161015713,
    sha256: '7f6aa62056efd8af9da13e0faa81cd3f284d2fb2e3b63de56fd2dfd3450910dc',
  },
  {
    name: 'decoder.onnx',
    from: 'xasrArchive',
    archiveMember: 'decoder-epoch-99-avg-1.onnx',
    bytes: 11309084,
    sha256: '72f47405d3c1033bebccbef82f90071e7b4ba3e71b9c986f2b74244b25723aed',
  },
  {
    name: 'joiner.int8.onnx',
    from: 'xasrArchive',
    archiveMember: 'joiner-epoch-99-avg-1.int8.onnx',
    bytes: 2581422,
    sha256: 'aedb7fa697b2ab43f20499826fff7c997eea7d67db77be97769aeeeb726e63b3',
  },
  {
    name: 'tokens.txt',
    from: 'xasrArchive',
    archiveMember: 'tokens.txt',
    bytes: 58806,
    sha256: 'b818a60878b9aae978cbb8ad594acbd403d76d1af2e31ef4197c84e2dbdba27c',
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
  {
    name: 'X_ASR_LICENSE.txt',
    remoteName: 'LICENSE',
    from: 'xasrLicense',
    bytes: 11357,
    sha256: 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4',
  },
])

export const ASR_RESOURCE_PATHS = Object.freeze(
  ASR_FILES.map((file) => `runtime/voice/${ASR_SUBDIR}/${file.name}`)
)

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
    name: 'sherpa-onnx-v2.0.4-win-x64-static-MT-Release-lib.tar.bz2',
    bytes: 130405260,
    sha256: 'e20324f24f74efd6977b7b17bd21f0304e019c49f57f03fc81b40302c29a2be3',
    patchPaths: false,
  },
]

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
  if (file.from === 'xasrLicense') {
    const { upstreamRepo, upstreamCommit, upstreamLicensePath } = X_ASR_PROVENANCE
    return `https://raw.githubusercontent.com/${upstreamRepo}/${upstreamCommit}/${file.remoteName ?? upstreamLicensePath}`
  }
  const source = HF_SOURCES[file.from]
  if (!source) {
    throw new Error(`No direct download URL for archive-sourced file ${file.name}`)
  }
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

const ASR_OK_STATES = new Set(['cached', 'downloaded', 'extracted'])

// Assembles the flat ASR contract dir: direct pinned downloads (Silero VAD + licenses) plus
// safely extracted & re-verified members from the ONE pinned official release archive.
// --check is offline (no network, no tar invocation); cached verified sets skip tar too.
export const ensureAsrModel = async ({
  destDir = ASR_DIR,
  archiveDir = X_ASR_ARCHIVE_DIR,
  files = ASR_FILES,
  archive = X_ASR_ARCHIVE,
  checkOnly = false,
  archiveDeps,
} = {}) => {
  const direct = files.filter((file) => file.from !== 'xasrArchive')
  const fromArchive = files.filter((file) => file.from === 'xasrArchive')
  const results = await ensurePinnedFiles(direct, destDir, voiceFileUrl, { checkOnly })
  const cachedArchiveFiles = fromArchive.filter(
    (file) => cachedFileState(destDir, file).state === 'ok'
  )
  if (fromArchive.length === 0) return results
  if (cachedArchiveFiles.length === fromArchive.length) {
    return [...results, ...fromArchive.map((file) => ({ file: file.name, state: 'cached' }))]
  }
  const archiveResult = await ensurePinnedFiles([archive], archiveDir, () => archive.url, {
    checkOnly,
  })
  results.push({ file: archive.name, state: archiveResult[0].state, archive: true })
  if (checkOnly) {
    const states = new Map(cachedArchiveFiles.map((file) => [file.name, 'cached']))
    for (const file of fromArchive) {
      const cached = states.get(file.name) ?? cachedFileState(destDir, file).state
      results.push({ file: file.name, state: cached })
    }
    return results
  }
  if (
    !ASR_OK_STATES.has(archiveResult[0].state) ||
    cachedFileState(archiveDir, archive).state !== 'ok'
  ) {
    throw new Error(`Pinned ASR archive unavailable: ${archive.name}`)
  }
  for (const file of fromArchive) {
    if (cachedArchiveFiles.includes(file)) continue
    const state = cachedFileState(destDir, file)
    if (state.state !== 'missing') rmSync(state.path, { force: true })
  }
  const extracted = await extractPinnedArchiveMembers({
    archivePath: join(archiveDir, archive.name),
    archiveStem: archive.stem,
    files: fromArchive,
    destDir,
    ...(archiveDeps ?? {}),
  })
  for (const file of files) {
    const state = cachedFileState(destDir, file)
    if (state.state !== 'ok') {
      throw new Error(`ASR cache verification failed for ${file.name}: ${state.state}`)
    }
  }
  return [...results, ...extracted]
}

const hostTarget = () => `${process.platform}-${process.arch}`

export const archivesForTargets = (all) =>
  all ? SHERPA_ARCHIVES : SHERPA_ARCHIVES.filter((archive) => archive.target === hostTarget())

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
  const results = await ensureAsrModel({ checkOnly })
  const archives = archivesForTargets(all)
  if (archives.length === 0) {
    results.push({ file: 'sherpa-onnx archive', state: `skipped (no pin for ${hostTarget()})` })
  }
  for (const archive of archives) {
    results.push(await ensureSherpaArchive(archive, { checkOnly }))
  }
  console.log(
    JSON.stringify({ dir: VOICE_MODEL_DIR, asrDir: ASR_DIR, checkOnly, results }, null, 2)
  )
  const failed = results.filter((entry) =>
    [entry.state, entry.pristine].some(
      (state) =>
        typeof state === 'string' &&
        !['cached', 'downloaded', 'extracted', 'ok'].includes(state) &&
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
