import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CommandPreset, SkillStatus } from '../shared/types.ts'
import { resolveBrandForPreset, resolvePresetHomeRoots } from './cli-roots.ts'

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

export const readSkillMarkdown = (): string =>
  normalizeNewlines(readFileSync(join(resolveSkillSourceDir(), 'SKILL.md'), 'utf8'))

export interface SkillInstallResult {
  installed: string[]
}

const resolveSkillHome = (home?: string): string => {
  const explicit = home ?? process.env.AGENT_STUDIO_SKILL_HOME
  if (explicit) return resolve(explicit)
  if (process.platform === 'win32') {
    const windowsHome = process.env.USERPROFILE ?? process.env.HOME
    if (windowsHome) return resolve(windowsHome)
  }
  return homedir()
}

const buildSkillArtifacts = (
  home: string,
  presets: CommandPreset[] = []
): Array<{ path: string; content: Buffer }> => {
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
  const add = (targetPath: string, content: Buffer) => {
    if (!map.has(targetPath)) map.set(targetPath, content)
  }
  const addSkillTree = (targetDir: string) => {
    for (const file of files) {
      add(join(targetDir, file.rel), file.content)
    }
  }

  const globalSkillDirs = [
    join(home, '.agents', 'skills', 'agent-studio'),
    join(home, '.claude', 'skills', 'agent-studio'),
    join(home, '.codex', 'skills', 'agent-studio'),
    join(home, '.gemini', 'skills', 'agent-studio'),
    join(home, '.gemini', 'antigravity-cli', 'skills', 'agent-studio'),
  ]
  for (const dir of globalSkillDirs) addSkillTree(dir)

  const globalCommands = buildCommands(join(home, '.claude', 'skills', 'agent-studio'))
  add(join(home, '.claude', 'commands', 'agent-studio.md'), globalCommands.claudeCommand)
  add(
    join(home, '.gemini', 'commands', 'agent-studio.toml'),
    buildCommands(join(home, '.gemini', 'skills', 'agent-studio')).geminiCommand
  )

  // Also sync into existing isolated wrapper harness homes for registered custom presets
  for (const preset of presets) {
    if (preset.is_builtin) continue
    const brand = resolveBrandForPreset(preset)
    const { wrapperRoots } = resolvePresetHomeRoots(preset, brand, home)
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

  return [...map.entries()].map(([path, content]) => ({ path, content }))
}

export const getAgentStudioSkillStatus = (
  home?: string,
  presets: CommandPreset[] = []
): SkillStatus => {
  const artifacts = buildSkillArtifacts(resolveSkillHome(home), presets)
  const installedPaths: string[] = []
  const missingPaths: string[] = []
  let upToDate = true

  for (const item of artifacts) {
    if (existsSync(item.path)) {
      installedPaths.push(item.path)
      try {
        if (!readFileSync(item.path).equals(item.content)) upToDate = false
      } catch {
        upToDate = false
      }
    } else {
      missingPaths.push(item.path)
      upToDate = false
    }
  }

  return {
    installed: missingPaths.length === 0,
    up_to_date: upToDate && missingPaths.length === 0,
    installed_paths: installedPaths,
    missing_paths: missingPaths,
    targets: artifacts.map((item) => item.path),
  }
}

export const installAgentStudioSkill = (
  home?: string,
  presets: CommandPreset[] = []
): SkillInstallResult => {
  const artifacts = buildSkillArtifacts(resolveSkillHome(home), presets)
  const installed: string[] = []

  for (const item of artifacts) {
    mkdirSync(dirname(item.path), { recursive: true })
    writeFileSync(item.path, item.content)
    installed.push(item.path)
  }

  return { installed }
}
