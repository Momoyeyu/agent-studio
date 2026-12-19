import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outMain = join(repoRoot, 'out', 'main')

const requiredEntries = [join(outMain, 'kernel', 'index.js'), join(outMain, 'cli', 'studio.js')]
const forbiddenOutputs = [join(outMain, 'index.js'), join(repoRoot, 'out', 'preload')]

const listJsFiles = (dir) =>
  readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) return listJsFiles(full)
    return entry.endsWith('.js') ? [full] : []
  })

const chunksDir = join(outMain, 'chunks')
const chunkFiles = existsSync(chunksDir) ? listJsFiles(chunksDir) : []
const files = [...requiredEntries, ...chunkFiles]

const missing = requiredEntries.filter((file) => !existsSync(file))
if (missing.length > 0) {
  console.error(
    `Process boundary audit failed: missing build output (run \`pnpm build\` first):\n${missing
      .map((f) => `  - ${relative(repoRoot, f)}`)
      .join('\n')}`
  )
  process.exit(1)
}

const forbiddenPresent = forbiddenOutputs.filter((file) => existsSync(file))
if (forbiddenPresent.length > 0) {
  console.error(
    `Process boundary audit failed: removed Electron outputs must not exist (run \`pnpm build\` to clean \`out/\`):\n${forbiddenPresent
      .map((f) => `  - ${relative(repoRoot, f)}`)
      .join('\n')}`
  )
  process.exit(1)
}

const electronImportRe =
  /(?:\bfrom\s*['"]electron(?:\/[^'"]*)?['"]|\bimport\s*['"]electron(?:\/[^'"]*)?['"]|\bimport\s*\(\s*['"]electron(?:\/[^'"]*)?['"]|\brequire\s*\(\s*['"]electron(?:\/[^'"]*)?['"])/g

const violations = []
for (const file of files) {
  const code = readFileSync(file, 'utf8')
  const rel = relative(repoRoot, file)
  for (const match of code.matchAll(electronImportRe)) {
    const offset = match.index ?? 0
    const line = code.slice(0, offset).split('\n').length
    violations.push(`${rel}:${line} -> ${match[0]}`)
  }
}

if (violations.length > 0) {
  console.error(
    `Process boundary audit failed: non-Electron bundles must never reference "electron":\n${violations
      .map((v) => `  - ${v}`)
      .join('\n')}`
  )
  process.exit(1)
}

console.log(
  `Process boundary audit passed: ${files.length} bundle(s) checked (kernel, cli, ${chunkFiles.length} chunk(s)); zero electron imports; no out/main/index.js or out/preload/.`
)
