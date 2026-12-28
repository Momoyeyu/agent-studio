#!/usr/bin/env node
// Fetches the pinned SenseVoiceSmall (sherpa-onnx int8) voice model into the gitignored
// .voice-model/ cache. Idempotent: a cache hit with a matching SHA-256 skips the network;
// any size or hash mismatch fails loudly so a poisoned cache can never reach a bundle.
import { createHash } from 'node:crypto'
import {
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
}
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000

export const VOICE_MODEL_DIR = join(REPO_ROOT, '.voice-model')
export const SENSEVOICE_DIR = join(VOICE_MODEL_DIR, 'sensevoice')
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
]

export const voiceFileUrl = (file) => {
  const source = HF_SOURCES[file.from]
  return `https://huggingface.co/${source.repo}/resolve/${source.revision}/${file.name}`
}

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

const downloadFile = async (file, destDir) => {
  const partial = join(destDir, `${file.name}.partial`)
  const response = await fetch(voiceFileUrl(file), {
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
  return file.name
}

export const ensureVoiceModel = async ({ checkOnly = false } = {}) => {
  const results = []
  for (const file of SENSEVOICE_FILES) {
    const cached = cachedFileState(SENSEVOICE_DIR, file)
    if (cached.state === 'ok') {
      results.push({ file: file.name, state: 'cached', sha256: file.sha256 })
      continue
    }
    if (checkOnly) {
      results.push({ file: file.name, state: cached.state })
      continue
    }
    if (cached.state !== 'missing') rmSync(cached.path, { force: true })
    await downloadFile(file, SENSEVOICE_DIR)
    results.push({ file: file.name, state: 'downloaded', sha256: file.sha256 })
  }
  return results
}

const isMainModule = () =>
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

const main = async () => {
  const checkOnly = process.argv.slice(2).includes('--check')
  const results = await ensureVoiceModel({ checkOnly })
  console.log(JSON.stringify({ dir: SENSEVOICE_DIR, sources: HF_SOURCES, results }, null, 2))
  const failed = results.filter((entry) => entry.state !== 'cached' && entry.state !== 'downloaded')
  if (failed.length > 0) {
    throw new Error(
      `Voice model cache incomplete: ${failed.map((entry) => `${entry.file} (${entry.state})`).join(', ')}`
    )
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
