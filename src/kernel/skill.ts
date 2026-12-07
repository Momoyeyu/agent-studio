import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

export const installAgentStudioSkill = (home = homedir()): SkillInstallResult => {
  const markdown = readSkillMarkdown()
  const bodyWithoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\n/, '')
  const installed: string[] = []

  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, 'utf8')
    installed.push(path)
  }

  const skillTargets = [
    join(home, '.agents', 'skills', 'agent-studio', 'SKILL.md'),
    join(home, '.claude', 'skills', 'agent-studio', 'SKILL.md'),
    join(home, '.codex', 'skills', 'agent-studio', 'SKILL.md'),
  ]
  for (const target of skillTargets) write(target, markdown)

  write(
    join(home, '.claude', 'commands', 'agent-studio.md'),
    `---\ndescription: Orchestrate Agent Studio leader/worker teams\n---\n\n${bodyWithoutFrontmatter}\n\nUser request: $ARGUMENTS\n`
  )

  const tomlPrompt = `${bodyWithoutFrontmatter}\n\nUser request: {{args}}\n`
    .replaceAll('\\', '\\\\')
    .replaceAll('"""', '\\"\\"\\"')
  write(
    join(home, '.gemini', 'commands', 'agent-studio.toml'),
    `description = "Orchestrate Agent Studio leader/worker teams"\nprompt = """\n${tomlPrompt}"""\n`
  )

  return { installed }
}
