import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUILD_IDENTITY } from '../shared/release-channel.ts'
import type { CommandPreset, RuntimeSyncFailure, SkillStatus } from '../shared/types.ts'
import { resolveBrandForPreset, resolvePresetHomeRoots } from './cli-roots.ts'
import {
  buildCliShimArtifacts,
  cliBinDir,
  formatSyncError,
  getCliShimStatus,
  isFileUpToDate,
  resolveCliEntry,
  studioHome,
  writeFileAtomicSync,
} from './paths.ts'

const moduleDir = dirname(fileURLToPath(import.meta.url))

const SKILL_CANDIDATES = [
  process.env.AGENT_STUDIO_SKILL_PATH,
  resolve(moduleDir, '../../skills/agent-studio'),
  resolve(moduleDir, '../../../skills/agent-studio'),
  resolve(moduleDir, '../skills/agent-studio'),
].filter((p): p is string => Boolean(p))

const normalizeNewlines = (text: string): string => text.replaceAll('\r\n', '\n')

const toPosixPath = (value: string): string => (sep === '\\' ? value.replaceAll('\\', '/') : value)

const resolveSkillSourceDir = (): string => {
  for (const candidate of SKILL_CANDIDATES) {
    if (!existsSync(candidate)) continue
    if (statSync(candidate).isDirectory()) {
      if (existsSync(join(candidate, 'SKILL.md'))) return candidate
      continue
    }
    if (candidate.endsWith('SKILL.md')) return dirname(candidate)
  }
  throw new Error('Bundled skills/agent-studio directory was not found')
}

const listRelativeFiles = (rootDir: string, currentDir = rootDir): string[] =>
  readdirSync(currentDir, { withFileTypes: true })
    .filter((entry) => entry.name !== '.DS_Store')
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) return listRelativeFiles(rootDir, fullPath)
      return entry.isFile() ? [relative(rootDir, fullPath)] : []
    })

const readBundledSkillFiles = (): Array<{ rel: string; content: Buffer }> => {
  const sourceDir = resolveSkillSourceDir()
  return listRelativeFiles(sourceDir).map((rel) => {
    const raw = readFileSync(join(sourceDir, rel))
    const content = rel.endsWith('.md')
      ? Buffer.from(normalizeNewlines(raw.toString('utf8')), 'utf8')
      : raw
    return { rel, content }
  })
}

let cachedSkillHash: string | null = null

export const computeBundledSkillHash = (): string => {
  if (cachedSkillHash) return cachedSkillHash
  const hash = createHash('sha256')
  const files = [...readBundledSkillFiles()].sort((a, b) =>
    toPosixPath(a.rel).localeCompare(toPosixPath(b.rel))
  )
  for (const file of files) {
    hash.update(toPosixPath(file.rel))
    hash.update('\0')
    hash.update(file.content)
    hash.update('\0')
  }
  cachedSkillHash = hash.digest('hex').slice(0, 12)
  return cachedSkillHash
}

export const readSkillMarkdown = (): string =>
  normalizeNewlines(readFileSync(join(resolveSkillSourceDir(), 'SKILL.md'), 'utf8'))

export interface SkillInstallResult {
  installed: string[]
}

export interface SyncRuntimeOptions {
  home?: string
  presets?: CommandPreset[]
  cliEntryPath?: string
  binDir?: string
  force?: boolean
}

const lastSyncState: {
  auto_updated: boolean
  last_sync_at: string | null
  sync_errors: RuntimeSyncFailure[]
} = {
  auto_updated: false,
  last_sync_at: null,
  sync_errors: [],
}

const hasExplicitSkillHome = (home?: string): boolean =>
  Boolean(home ?? process.env.AGENT_STUDIO_SKILL_HOME)

const resolveSkillHome = (home?: string): string => {
  const explicit = home ?? process.env.AGENT_STUDIO_SKILL_HOME
  if (explicit) return resolve(explicit)
  if (BUILD_IDENTITY.isBeta) return join(studioHome(), 'skill-home')
  if (process.platform === 'win32') {
    const windowsHome = process.env.USERPROFILE ?? process.env.HOME
    if (windowsHome) return resolve(windowsHome)
  }
  return homedir()
}

const resolveRuntimePresets = (
  home: string | undefined,
  presets: CommandPreset[]
): CommandPreset[] => (BUILD_IDENTITY.isBeta && !hasExplicitSkillHome(home) ? [] : presets)

const buildSkillArtifacts = (
  home: string,
  presets: CommandPreset[] = []
): { artifacts: Array<{ path: string; content: Buffer }>; skillDirs: string[] } => {
  const files = readBundledSkillFiles()
  const markdown =
    files.find((file) => file.rel === 'SKILL.md')?.content.toString('utf8') ?? readSkillMarkdown()
  const bodyWithoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\n/, '')
  const hasReferences = files.some((file) => file.rel.startsWith(`references${sep}`))

  const buildCommands = (skillDir: string) => {
    const referenceHint = hasReferences
      ? `\nSkill directory (read reference files on demand): \`${toPosixPath(skillDir)}\`\n`
      : ''
    const claudeCommand = `---\ndescription: Orchestrate Agent Studio leader/worker teams\n---\n\n${bodyWithoutFrontmatter}${referenceHint}\nUser request: $ARGUMENTS\n`
    const tomlPrompt = `${bodyWithoutFrontmatter}${referenceHint}\nUser request: {{args}}\n`
      .replaceAll('\\', '\\\\')
      .replaceAll('"""', '\\"\\"\\"')
    const geminiCommand = `description = "Orchestrate Agent Studio leader/worker teams"\nprompt = """\n${tomlPrompt}"""\n`
    return {
      claudeCommand: Buffer.from(claudeCommand, 'utf8'),
      geminiCommand: Buffer.from(geminiCommand, 'utf8'),
    }
  }

  const map = new Map<string, Buffer>()
  const skillDirSet = new Set<string>()
  const add = (targetPath: string, content: Buffer) => {
    if (!map.has(targetPath)) map.set(targetPath, content)
  }
  const addSkillTree = (targetDir: string) => {
    skillDirSet.add(targetDir)
    for (const file of files) {
      add(join(targetDir, file.rel), file.content)
    }
  }
  const addHomeTargets = (targetHome: string, includeAntigravity: boolean) => {
    addSkillTree(join(targetHome, '.agents', 'skills', 'agent-studio'))
    addSkillTree(join(targetHome, '.claude', 'skills', 'agent-studio'))
    addSkillTree(join(targetHome, '.codex', 'skills', 'agent-studio'))
    addSkillTree(join(targetHome, '.gemini', 'skills', 'agent-studio'))
    if (includeAntigravity) {
      addSkillTree(join(targetHome, '.gemini', 'antigravity-cli', 'skills', 'agent-studio'))
    }
    add(
      join(targetHome, '.claude', 'commands', 'agent-studio.md'),
      buildCommands(join(targetHome, '.claude', 'skills', 'agent-studio')).claudeCommand
    )
    add(
      join(targetHome, '.gemini', 'commands', 'agent-studio.toml'),
      buildCommands(join(targetHome, '.gemini', 'skills', 'agent-studio')).geminiCommand
    )
  }

  addHomeTargets(home, true)

  // Also sync into isolated wrapper harness homes (CLAUDE_CONFIG_DIR / custom HOME / harness dirs)
  for (const preset of presets) {
    if (preset.is_builtin) continue
    const brand = resolveBrandForPreset(preset)
    const { home: presetHome, wrapperRoots } = resolvePresetHomeRoots(preset, brand, home)
    if (presetHome !== home) {
      addHomeTargets(presetHome, existsSync(join(presetHome, '.gemini', 'antigravity-cli')))
    }
    for (const root of wrapperRoots) {
      if (brand === 'agy' || brand === 'gemini') {
        if (existsSync(join(root, '.gemini', 'antigravity-cli'))) {
          addSkillTree(join(root, '.gemini', 'antigravity-cli', 'skills', 'agent-studio'))
        }
        if (existsSync(join(root, '.gemini'))) {
          addSkillTree(join(root, '.gemini', 'skills', 'agent-studio'))
        }
      } else if (brand === 'claude') {
        const skillDir = join(root, 'skills', 'agent-studio')
        addSkillTree(skillDir)
        add(join(root, 'commands', 'agent-studio.md'), buildCommands(skillDir).claudeCommand)
      } else if (brand === 'codex') {
        addSkillTree(join(root, 'skills', 'agent-studio'))
      } else {
        addSkillTree(join(root, '.agents', 'skills', 'agent-studio'))
      }
    }
  }

  return {
    artifacts: [...map.entries()].map(([path, content]) => ({ path, content })),
    skillDirs: [...skillDirSet],
  }
}

const pruneEmptyDirs = (rootDir: string, currentDir = rootDir): void => {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(rootDir, join(currentDir, entry.name))
  }
  if (currentDir !== rootDir && readdirSync(currentDir).length === 0) {
    rmdirSync(currentDir)
  }
}

const pruneStaleSkillFiles = (
  skillDirs: string[],
  expectedPaths: Set<string>,
  errors: RuntimeSyncFailure[]
): boolean => {
  let changed = false
  for (const skillDir of skillDirs) {
    if (!existsSync(skillDir)) continue
    try {
      if (!statSync(skillDir).isDirectory()) continue
      const refsDir = join(skillDir, 'references')
      if (!existsSync(refsDir) || !statSync(refsDir).isDirectory()) continue
      for (const rel of listRelativeFiles(refsDir)) {
        const fullPath = join(refsDir, rel)
        if (expectedPaths.has(fullPath)) continue
        rmSync(fullPath, { force: true })
        changed = true
      }
      pruneEmptyDirs(refsDir)
    } catch (err) {
      errors.push({ path: skillDir, error: formatSyncError(err) })
    }
  }
  return changed
}

const syncArtifacts = (
  artifacts: Array<{ path: string; content: Buffer; executable?: boolean }>,
  errors: RuntimeSyncFailure[],
  force = false
): boolean => {
  let changed = false
  for (const item of artifacts) {
    if (!force && isFileUpToDate(item.path, item.content, item.executable ?? false)) continue
    try {
      writeFileAtomicSync(item.path, item.content, item.executable ?? false)
      changed = true
    } catch (err) {
      errors.push({ path: item.path, error: formatSyncError(err) })
    }
  }
  return changed
}

const buildRuntimeStatus = (
  resolvedHome: string,
  presets: CommandPreset[],
  cliEntryPath?: string,
  binDir?: string,
  syncErrors: RuntimeSyncFailure[] = lastSyncState.sync_errors
): SkillStatus => {
  const { artifacts } = buildSkillArtifacts(resolvedHome, presets)
  const installedPaths: string[] = []
  const missingPaths: string[] = []
  let skillUpToDate = true

  for (const item of artifacts) {
    if (existsSync(item.path)) {
      installedPaths.push(item.path)
      if (!isFileUpToDate(item.path, item.content)) skillUpToDate = false
    } else {
      missingPaths.push(item.path)
      skillUpToDate = false
    }
  }

  const effectiveCliEntry = cliEntryPath ?? resolveCliEntry()
  const effectiveBinDir = binDir ?? cliBinDir()
  const knownArtifacts = new Map<string, { path: string; content: Buffer; executable?: boolean }>(
    artifacts.map((item) => [item.path, item])
  )
  for (const item of buildCliShimArtifacts(effectiveCliEntry, process.platform, effectiveBinDir)) {
    knownArtifacts.set(item.path, item)
  }
  // Clear per-file sync errors once the file on disk matches again (e.g. the user repaired it
  // via `studio skill install` in a terminal); keep directory-level errors until the next sync.
  const activeSyncErrors = syncErrors.filter((failure) => {
    const artifact = knownArtifacts.get(failure.path)
    if (!artifact) return true
    return !isFileUpToDate(artifact.path, artifact.content, artifact.executable ?? false)
  })
  const cliShim = getCliShimStatus(
    effectiveCliEntry,
    effectiveBinDir,
    process.platform,
    activeSyncErrors
  )
  const includeCliShim = Boolean(cliEntryPath)

  return {
    installed: missingPaths.length === 0,
    up_to_date:
      skillUpToDate &&
      missingPaths.length === 0 &&
      activeSyncErrors.length === 0 &&
      (!includeCliShim || cliShim.up_to_date),
    installed_paths: installedPaths,
    missing_paths: missingPaths,
    targets: artifacts.map((item) => item.path),
    skill_hash: computeBundledSkillHash(),
    auto_updated: lastSyncState.auto_updated,
    last_sync_at: lastSyncState.last_sync_at,
    sync_errors: activeSyncErrors,
    cli_shim: cliShim,
  }
}

export const syncAgentStudioRuntime = (options: SyncRuntimeOptions = {}): SkillStatus => {
  const resolvedHome = resolveSkillHome(options.home)
  const presets = resolveRuntimePresets(options.home, options.presets ?? [])
  const binDir = options.binDir ?? cliBinDir()
  const syncErrors: RuntimeSyncFailure[] = []
  let changed = false

  try {
    const { artifacts, skillDirs } = buildSkillArtifacts(resolvedHome, presets)
    if (syncArtifacts(artifacts, syncErrors, options.force)) changed = true
    if (pruneStaleSkillFiles(skillDirs, new Set(artifacts.map((a) => a.path)), syncErrors)) {
      changed = true
    }
  } catch (err) {
    syncErrors.push({ path: resolvedHome, error: formatSyncError(err) })
  }

  if (options.cliEntryPath) {
    try {
      const shimArtifacts = buildCliShimArtifacts(options.cliEntryPath, process.platform, binDir)
      if (syncArtifacts(shimArtifacts, syncErrors, options.force)) changed = true
    } catch (err) {
      syncErrors.push({ path: binDir, error: formatSyncError(err) })
    }
  }

  lastSyncState.auto_updated = changed
  lastSyncState.last_sync_at = new Date().toISOString()
  lastSyncState.sync_errors = syncErrors

  return buildRuntimeStatus(resolvedHome, presets, options.cliEntryPath, binDir, syncErrors)
}

export const getAgentStudioSkillStatus = (
  home?: string,
  presets: CommandPreset[] = [],
  cliEntryPath?: string,
  binDir?: string
): SkillStatus =>
  buildRuntimeStatus(
    resolveSkillHome(home),
    resolveRuntimePresets(home, presets),
    cliEntryPath,
    binDir
  )

export const installAgentStudioSkill = (
  home?: string,
  presets: CommandPreset[] = []
): SkillInstallResult => {
  const { artifacts, skillDirs } = buildSkillArtifacts(
    resolveSkillHome(home),
    resolveRuntimePresets(home, presets)
  )
  const errors: RuntimeSyncFailure[] = []
  syncArtifacts(artifacts, errors)
  pruneStaleSkillFiles(skillDirs, new Set(artifacts.map((a) => a.path)), errors)
  return { installed: artifacts.map((item) => item.path) }
}
