import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CommandPreset, SkillStatus } from '../shared/types.ts'
import { resolveBrandForPreset, resolvePresetHomeRoots } from './cli-roots.ts'

const moduleDir = dirname(fileURLToPath(import.meta.url))

const SKILL_CANDIDATES = [
  process.env.AGENT_STUDIO_SKILL_PATH,
  resolve(moduleDir, '../../skills/agent-studio/SKILL.md'),
  resolve(moduleDir, '../../../skills/agent-studio/SKILL.md'),
  resolve(moduleDir, '../skills/agent-studio/SKILL.md'),
].filter((p): p is string => Boolean(p))

export const readSkillMarkdown = (): string => {
  for (const candidate of SKILL_CANDIDATES) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }
  throw new Error('Bundled skills/agent-studio/SKILL.md was not found')
}

export interface SkillInstallResult {
  installed: string[]
}

const resolveSkillHome = (home?: string): string =>
  home ?? process.env.AGENT_STUDIO_SKILL_HOME ?? homedir()

const buildSkillArtifacts = (
  home: string,
  presets: CommandPreset[] = []
): Array<{ path: string; content: string }> => {
  const markdown = readSkillMarkdown()
  const bodyWithoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\n/, '')
  const claudeCommand = `---\ndescription: Orchestrate Agent Studio leader/worker teams\n---\n\n${bodyWithoutFrontmatter}\n\nUser request: $ARGUMENTS\n`
  const tomlPrompt = `${bodyWithoutFrontmatter}\n\nUser request: {{args}}\n`
    .replaceAll('\\', '\\\\')
    .replaceAll('"""', '\\"\\"\\"')
  const geminiCommand = `description = "Orchestrate Agent Studio leader/worker teams"\nprompt = """\n${tomlPrompt}"""\n`

  const map = new Map<string, string>()
  const add = (targetPath: string, content: string) => {
    if (!map.has(targetPath)) map.set(targetPath, content)
  }

  add(join(home, '.agents', 'skills', 'agent-studio', 'SKILL.md'), markdown)
  add(join(home, '.claude', 'skills', 'agent-studio', 'SKILL.md'), markdown)
  add(join(home, '.codex', 'skills', 'agent-studio', 'SKILL.md'), markdown)
  add(join(home, '.gemini', 'skills', 'agent-studio', 'SKILL.md'), markdown)
  add(join(home, '.gemini', 'antigravity-cli', 'skills', 'agent-studio', 'SKILL.md'), markdown)
  add(join(home, '.claude', 'commands', 'agent-studio.md'), claudeCommand)
  add(join(home, '.gemini', 'commands', 'agent-studio.toml'), geminiCommand)

  // Also sync into existing isolated wrapper harness homes for registered custom presets
  for (const preset of presets) {
    if (preset.is_builtin) continue
    const brand = resolveBrandForPreset(preset)
    const { wrapperRoots } = resolvePresetHomeRoots(preset, brand, home)
    for (const root of wrapperRoots) {
      if (brand === 'agy' || brand === 'gemini') {
        if (existsSync(join(root, '.gemini', 'antigravity-cli'))) {
          add(
            join(root, '.gemini', 'antigravity-cli', 'skills', 'agent-studio', 'SKILL.md'),
            markdown
          )
        }
        if (existsSync(join(root, '.gemini'))) {
          add(join(root, '.gemini', 'skills', 'agent-studio', 'SKILL.md'), markdown)
        }
      } else if (brand === 'claude') {
        add(join(root, 'skills', 'agent-studio', 'SKILL.md'), markdown)
        add(join(root, 'commands', 'agent-studio.md'), claudeCommand)
      } else if (brand === 'codex') {
        add(join(root, 'skills', 'agent-studio', 'SKILL.md'), markdown)
      } else {
        add(join(root, '.agents', 'skills', 'agent-studio', 'SKILL.md'), markdown)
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
        if (readFileSync(item.path, 'utf8') !== item.content) upToDate = false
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
    writeFileSync(item.path, item.content, 'utf8')
    installed.push(item.path)
  }

  return { installed }
}
