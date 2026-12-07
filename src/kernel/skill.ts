import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SkillStatus } from '../shared/types.ts'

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

const buildSkillArtifacts = (home: string): Array<{ path: string; content: string }> => {
  const markdown = readSkillMarkdown()
  const bodyWithoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\n/, '')
  const tomlPrompt = `${bodyWithoutFrontmatter}\n\nUser request: {{args}}\n`
    .replaceAll('\\', '\\\\')
    .replaceAll('"""', '\\"\\"\\"')

  return [
    { path: join(home, '.agents', 'skills', 'agent-studio', 'SKILL.md'), content: markdown },
    { path: join(home, '.claude', 'skills', 'agent-studio', 'SKILL.md'), content: markdown },
    { path: join(home, '.codex', 'skills', 'agent-studio', 'SKILL.md'), content: markdown },
    {
      path: join(home, '.claude', 'commands', 'agent-studio.md'),
      content: `---\ndescription: Orchestrate Agent Studio leader/worker teams\n---\n\n${bodyWithoutFrontmatter}\n\nUser request: $ARGUMENTS\n`,
    },
    {
      path: join(home, '.gemini', 'commands', 'agent-studio.toml'),
      content: `description = "Orchestrate Agent Studio leader/worker teams"\nprompt = """\n${tomlPrompt}"""\n`,
    },
  ]
}

export const getAgentStudioSkillStatus = (home?: string): SkillStatus => {
  const artifacts = buildSkillArtifacts(resolveSkillHome(home))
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

export const installAgentStudioSkill = (home?: string): SkillInstallResult => {
  const artifacts = buildSkillArtifacts(resolveSkillHome(home))
  const installed: string[] = []

  for (const item of artifacts) {
    mkdirSync(dirname(item.path), { recursive: true })
    writeFileSync(item.path, item.content, 'utf8')
    installed.push(item.path)
  }

  return { installed }
}
