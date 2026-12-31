import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PATCH_FROM = '/Users/runner/work/'
export const PATCH_TO = '/build/sherpa-onnx/'
const FORBIDDEN_NEEDLE = '/Users/'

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

export const archiveStem = (name) => name.replace(/\.tar\.bz2$/, '')

export const extractArchive = (archivePath, destDir) => {
  mkdirSync(destDir, { recursive: true })
  execFileSync('tar', ['-xjf', archivePath, '-C', destDir], { stdio: 'pipe' })
}

export const repackArchive = (sourceDir, stem, outPath) => {
  const tmp = `${outPath}.partial`
  execFileSync('tar', ['-cjf', tmp, '-C', sourceDir, stem], { stdio: 'pipe' })
  renameSync(tmp, outPath)
}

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
