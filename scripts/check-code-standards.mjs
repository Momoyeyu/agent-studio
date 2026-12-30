#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..')
const SRC_DIR = join(REPO_ROOT, 'src')

const NEW_FILE_MAX_LINES = 400
const WARN_FILE_LINES = 500
const SPLIT_FILE_LINES = 800
const AREAS = ['shared', 'kernel', 'cli', 'renderer', 'ui']
const CODE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/
const HYGIENE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|css)$/

// Ratchet ceiling for files already above 400 lines. Lower entries as files are split;
// raise only deliberately via `node scripts/check-code-standards.mjs --update-baseline`.
// BASELINE_START
const FILE_LINE_BASELINE = {
  'src/kernel/db.ts': 764,
  'src/kernel/input-writer.ts': 577,
  'src/kernel/paths.ts': 407,
  'src/kernel/pty-manager.ts': 593,
  'src/kernel/service.ts': 790,
}
// BASELINE_END

const toPosix = (p) => p.split(sep).join('/')
const relPath = (abs) => toPosix(relative(REPO_ROOT, abs))
const countLines = (text) =>
  text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)

const listFiles = (dir, matcher) => {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) return listFiles(full, matcher)
    return matcher.test(entry) ? [full] : []
  })
}

const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const checkHygiene = (files, errors) => {
  for (const file of files) {
    const rel = relPath(file)
    const text = readFileSync(file, 'utf8')
    if (text.includes('\r')) errors.push(`${rel}: CRLF/CR line endings (use LF)`)
    if (text.length > 0 && !text.endsWith('\n')) {
      errors.push(`${rel}: missing trailing newline`)
    }
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      if (/[ \t]+$/.test(line)) errors.push(`${rel}:${index + 1}: trailing whitespace`)
    })
    if (CODE_FILE_RE.test(file) && stripComments(text).includes('\t')) {
      errors.push(`${rel}: tab character in code (use 2 spaces)`)
    }
  }
}

const allowedDrift = () => 25
const formatCount = (n) => String(n).padStart(4)

const checkFileSizes = (files, errors, warnings) => {
  const oversized = []
  for (const file of files) {
    const rel = relPath(file)
    const lines = countLines(readFileSync(file, 'utf8'))
    const base = FILE_LINE_BASELINE[rel]
    if (base === undefined) {
      if (lines > NEW_FILE_MAX_LINES) {
        errors.push(
          `${rel}: ${lines} lines exceeds the ${NEW_FILE_MAX_LINES}-line limit for new files. Split by single responsibility.`
        )
      }
    } else if (lines > base + allowedDrift(base)) {
      errors.push(
        `${rel}: grew from ${base} to ${lines} lines (limit ${base + allowedDrift(base)}). Extract a cohesive module instead of growing oversized files.`
      )
    } else if (lines > base) {
      warnings.push(
        `${rel}: grew ${base} -> ${lines} lines; prefer extracting helpers over adding to large files.`
      )
    }
    if (lines > WARN_FILE_LINES) oversized.push({ file: rel, lines })
  }
  oversized.sort((a, b) => b.lines - a.lines)
  for (const item of oversized) {
    if (item.lines > SPLIT_FILE_LINES) {
      warnings.push(
        `${item.file}: ${item.lines} lines (> ${SPLIT_FILE_LINES}) — on the split backlog.`
      )
    }
  }
  return oversized
}

const extractImports = (source) => {
  const code = stripComments(source)
  const refs = []
  for (const m of code.matchAll(/\b(import|export)\s+(?:([^"'`]*?)\s+from\s+)?['"]([^'"]+)['"]/g)) {
    if (m[3]) refs.push({ spec: m[3], typeOnly: /^\s*type\b/.test(m[2] ?? '') })
  }
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (m[1]) refs.push({ spec: m[1], typeOnly: false })
  }
  for (const m of code.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (m[1]) refs.push({ spec: m[1], typeOnly: false })
  }
  return refs
}

const resolveAliasOrRelative = (fromFile, spec) => {
  if (spec === '@/ui') return join(SRC_DIR, 'ui', 'index.ts')
  if (spec.startsWith('@/ui/')) return join(SRC_DIR, 'ui', spec.slice('@/ui/'.length))
  if (!spec.startsWith('.')) return null
  return resolve(dirname(fromFile), spec)
}

const resolveCodeModule = (candidate) => {
  if (!candidate) return null
  const attempts = [
    candidate,
    `${candidate}.ts`,
    `${candidate}.tsx`,
    join(candidate, 'index.ts'),
    join(candidate, 'index.tsx'),
  ]
  for (const attempt of attempts) {
    if (
      attempt.startsWith(SRC_DIR + sep) &&
      CODE_FILE_RE.test(attempt) &&
      existsSync(attempt) &&
      statSync(attempt).isFile()
    ) {
      return attempt
    }
  }
  return null
}

const areaOf = (absFile) => {
  const area = toPosix(relative(SRC_DIR, absFile)).split('/')[0]
  return AREAS.includes(area) ? area : null
}

const isElectron = (spec) => spec === 'electron' || spec.startsWith('electron/')
const isNodeBuiltin = (spec) => spec.startsWith('node:')
const isTauriApi = (spec) => spec === '@tauri-apps/api' || spec.startsWith('@tauri-apps/api/')
const TAURI_HOST_MODULE = 'src/renderer/src/bridge/tauri-host.ts'
const LEGACY_ELECTRON_BRIDGE = join(SRC_DIR, 'renderer', 'src', 'bridge', 'electron-bridge.ts')

const violatesBoundary = (fromArea, targetArea, ref) => {
  const { spec, typeOnly } = ref
  switch (fromArea) {
    case 'shared':
      return (
        isElectron(spec) || isNodeBuiltin(spec) || (targetArea !== null && targetArea !== 'shared')
      )
    case 'kernel':
      return isElectron(spec) || ['renderer', 'ui', 'cli'].includes(targetArea)
    case 'cli':
      return isElectron(spec) || ['renderer', 'ui'].includes(targetArea)
    case 'renderer':
    case 'ui':
      return (
        !typeOnly &&
        (isElectron(spec) || isNodeBuiltin(spec) || ['kernel', 'cli'].includes(targetArea))
      )
    default:
      return false
  }
}

const findRuntimeCycles = (graph) => {
  let index = 0
  const indices = new Map()
  const lowLink = new Map()
  const onStack = new Set()
  const stack = []
  const cycles = []

  const visit = (node) => {
    indices.set(node, index)
    lowLink.set(node, index)
    index += 1
    stack.push(node)
    onStack.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!indices.has(next)) {
        visit(next)
        lowLink.set(node, Math.min(lowLink.get(node), lowLink.get(next)))
      } else if (onStack.has(next)) {
        lowLink.set(node, Math.min(lowLink.get(node), indices.get(next)))
      }
    }
    if (lowLink.get(node) === indices.get(node)) {
      const component = []
      let member
      do {
        member = stack.pop()
        onStack.delete(member)
        component.push(member)
      } while (member !== node)
      if (component.length > 1 || (graph.get(node) ?? []).includes(node)) {
        cycles.push(component.map(relPath))
      }
    }
  }

  for (const node of graph.keys()) {
    if (!indices.has(node)) visit(node)
  }
  return cycles
}

const buildGraph = (codeFiles, errors) => {
  const modules = new Map()
  for (const file of codeFiles) modules.set(file, { allOut: new Set(), runtimeOut: new Set() })

  // Transitional: api.ts keeps window.agentStudio only while the legacy Electron bridge file
  // exists; once it is deleted, the ban covers every file under src/ with no exceptions.
  const allowLegacyApiGlobal = existsSync(LEGACY_ELECTRON_BRIDGE)
  for (const file of codeFiles) {
    const rel = relPath(file)
    const fromArea = areaOf(file)
    const text = readFileSync(file, 'utf8')
    const isLegacyApiGlobal = allowLegacyApiGlobal && rel === 'src/renderer/src/api.ts'
    if (!isLegacyApiGlobal && /\bwindow\.agentStudio\b/.test(stripComments(text))) {
      errors.push(
        `${rel}: window.agentStudio is forbidden; use src/renderer/src/bridge/ (Tauri host + direct Kernel transport)`
      )
    }

    for (const ref of extractImports(text)) {
      if (isTauriApi(ref.spec) && rel !== TAURI_HOST_MODULE) {
        errors.push(`${rel}: import '@tauri-apps/api' only in ${TAURI_HOST_MODULE}`)
      }
      const candidate = resolveAliasOrRelative(file, ref.spec)
      const target = resolveCodeModule(candidate)
      const targetArea = target ? areaOf(target) : null
      if (violatesBoundary(fromArea, targetArea, ref)) {
        errors.push(`${rel}: forbidden import '${ref.spec}' in src/${fromArea}/`)
      }
      if (target && target !== file) {
        modules.get(file).allOut.add(target)
        if (!ref.typeOnly) modules.get(file).runtimeOut.add(target)
      }
    }
  }

  const runtimeGraph = new Map([...modules].map(([file, m]) => [file, [...m.runtimeOut]]))
  for (const cycle of findRuntimeCycles(runtimeGraph)) {
    errors.push(`Import cycle: ${cycle.join(' -> ')}`)
  }

  const inbound = new Map([...modules.keys()].map((file) => [file, 0]))
  for (const m of modules.values()) {
    for (const target of m.allOut) inbound.set(target, (inbound.get(target) ?? 0) + 1)
  }
  return [...modules].map(([file, m]) => {
    const ca = inbound.get(file) ?? 0
    const ce = m.allOut.size
    const instability = ca + ce === 0 ? 0 : ce / (ca + ce)
    return { file: relPath(file), area: areaOf(file), ca, ce, instability }
  })
}

const TAURI_COMMANDS_FILE = join(REPO_ROOT, 'src-tauri', 'src', 'commands.rs')
// Non-blocking state read, never stops or joins a capture; every other host_voice_* command must be async.
const SYNC_VOICE_COMMANDS = new Set(['host_voice_get_state'])

const checkVoiceCommands = (errors) => {
  if (!existsSync(TAURI_COMMANDS_FILE)) return
  const source = stripComments(readFileSync(TAURI_COMMANDS_FILE, 'utf8'))
  const commandRe = /#\[tauri::command[^\]]*\]\s*pub\s+(async\s+)?fn\s+(host_voice_\w+)/g
  for (const match of source.matchAll(commandRe)) {
    const [, isAsync, name] = match
    if (isAsync || SYNC_VOICE_COMMANDS.has(name)) continue
    const line = source.slice(0, match.index).split('\n').length
    errors.push(
      `${relPath(TAURI_COMMANDS_FILE)}:${line}: ${name} must be 'pub async fn' (blocking voice work belongs in spawn_blocking, never on the main thread)`
    )
  }
}

const summarizeAreas = (metrics) =>
  AREAS.map((area) => {
    const rows = metrics.filter((m) => m.area === area)
    const avgI =
      rows.length === 0 ? 0 : rows.reduce((sum, m) => sum + m.instability, 0) / rows.length
    return {
      area,
      modules: rows.length,
      ca: rows.reduce((sum, m) => sum + m.ca, 0),
      ce: rows.reduce((sum, m) => sum + m.ce, 0),
      avgInstability: Number(avgI.toFixed(2)),
    }
  }).filter((row) => row.modules > 0)

const updateBaseline = (codeFiles) => {
  const entries = codeFiles
    .map((file) => [relPath(file), countLines(readFileSync(file, 'utf8'))])
    .filter(([, lines]) => lines > NEW_FILE_MAX_LINES)
    .sort(([a], [b]) => a.localeCompare(b))
  const body = entries.map(([file, lines]) => `  '${file}': ${lines},`).join('\n')
  const source = readFileSync(SCRIPT_PATH, 'utf8')
  const updated = source.replace(
    /\/\/ BASELINE_START[\s\S]*?\/\/ BASELINE_END/,
    `// BASELINE_START\nconst FILE_LINE_BASELINE = {\n${body}\n}\n// BASELINE_END`
  )
  writeFileSync(SCRIPT_PATH, updated)
  console.log(`Updated size baseline for ${entries.length} files (> ${NEW_FILE_MAX_LINES} lines).`)
}

const printReport = (report, showMetrics) => {
  const { codeFiles, errors, warnings, areaSummary, oversized, metrics, durationMs } = report
  console.log(`Code standards check (${codeFiles.length} modules in ${durationMs}ms)`)
  console.log('\nCoupling by process area (Ca=inbound, Ce=outbound, I=Ce/(Ca+Ce)):')
  for (const row of areaSummary) {
    const line = `  ${row.area.padEnd(9)} modules=${String(row.modules).padStart(3)}`
    console.log(
      `${line}  Ca=${formatCount(row.ca)}  Ce=${formatCount(row.ce)}  avg I=${row.avgInstability.toFixed(2)}`
    )
  }
  if (showMetrics) {
    const byCa = [...metrics].sort((a, b) => b.ca - a.ca).slice(0, 8)
    const byCe = [...metrics].sort((a, b) => b.ce - a.ce).slice(0, 8)
    console.log('\nHighest fan-in (Ca — widest blast radius when changed):')
    for (const m of byCa) console.log(`  ${String(m.ca).padStart(3)}  ${m.file}`)
    console.log('\nHighest fan-out (Ce — most coupled modules):')
    for (const m of byCe) console.log(`  ${String(m.ce).padStart(3)}  ${m.file}`)
  }
  if (oversized.length > 0) {
    const splitCount = oversized.filter((o) => o.lines > SPLIT_FILE_LINES).length
    console.log(
      `\nFile size budget: ${oversized.length} files > ${WARN_FILE_LINES} lines (${splitCount} > ${SPLIT_FILE_LINES} on the split backlog; ceilings pinned by ratchet).`
    )
  }
  for (const warning of warnings) console.warn(`WARN  ${warning}`)
  for (const error of errors) console.error(`ERROR ${error}`)
}

const main = () => {
  const startedAt = performance.now()
  const args = new Set(process.argv.slice(2))
  const codeFiles = listFiles(SRC_DIR, CODE_FILE_RE).sort()
  if (args.has('--update-baseline')) {
    updateBaseline(codeFiles)
    return
  }

  const errors = []
  const warnings = []
  for (const removed of ['main', 'preload']) {
    if (existsSync(join(SRC_DIR, removed))) {
      errors.push(`src/${removed}/ was removed; Electron main/preload modules are forbidden`)
    }
  }
  checkHygiene(listFiles(SRC_DIR, HYGIENE_FILE_RE), errors)
  const oversized = checkFileSizes(codeFiles, errors, warnings)
  const metrics = buildGraph(codeFiles, errors)
  checkVoiceCommands(errors)
  const durationMs = Math.round(performance.now() - startedAt)
  const report = {
    ok: errors.length === 0,
    durationMs,
    codeFiles,
    errors,
    warnings,
    areaSummary: summarizeAreas(metrics),
    oversized,
    metrics,
  }

  if (args.has('--json')) {
    const { codeFiles: _files, ...jsonReport } = report
    console.log(JSON.stringify(jsonReport, null, 2))
  } else {
    printReport(report, args.has('--metrics'))
  }

  if (errors.length > 0) {
    console.error(`\nCode standards check failed with ${errors.length} error(s).`)
    process.exitCode = 1
  } else {
    console.log(`\nCode standards check passed (${warnings.length} warning(s), ${durationMs}ms).`)
  }
}

main()
