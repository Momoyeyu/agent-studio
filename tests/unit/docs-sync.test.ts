import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import { USAGE } from '../../src/cli/format.ts'
import {
  BUILTIN_PRESET_IDS,
  PUBLIC_CLI_CAPABILITIES,
  preferredPermissionMode,
} from '../../src/shared/presets.ts'
import type { PermissionModeOption, SessionCaptureSpec } from '../../src/shared/types.ts'

interface DocsPresetEntry {
  id: string
  display_name: string
  command: string
  paste_style: 'bracketed' | 'plain'
  model_flag: string
  resume_example: string
  session_capture: SessionCaptureSpec | null
  config_discovery: string
  permission_modes: PermissionModeOption[]
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const DOCS_DIR = join(REPO_ROOT, 'docs')
const SKILL_DIR = join(REPO_ROOT, 'skills', 'agent-studio')
const INDEX_HTML = readFileSync(join(DOCS_DIR, 'index.html'), 'utf8')
const SKILL_MD = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8')
const CLI_REF_MD = readFileSync(join(SKILL_DIR, 'references', 'cli.md'), 'utf8')

const forbiddenPatterns = [
  /\bfile:\/\//i,
  /\/Users\/[a-z0-9._-]+\//i,
  /\/home\/[a-z0-9._-]+\//i,
  /https?:\/\/(?:192\.168|10\.\d+|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+/i,
]

const extractUsageCommands = (usage: string): string[] => {
  const commands: string[] = []
  for (const match of usage.matchAll(/^\s{2}studio\s+(.+)$/gm)) {
    const expr = match[1] ?? ''
    for (const branch of expr.split('|')) {
      const tokens = branch.trim().split(/\s+/)
      const head = tokens[0]
      if (!head || head.startsWith('-') || head.startsWith('<')) continue
      const sub = tokens[1]
      const cmd =
        (head === 'alias' || head === 'skill') &&
        sub &&
        !sub.startsWith('-') &&
        !sub.startsWith('<')
          ? `${head} ${sub}`
          : head
      commands.push(cmd)
    }
  }
  return commands
}

const extractDocsCommandIds = (html: string): string[] => {
  const block = html.match(/const COMMANDS = \[([\s\S]*?)\];/)?.[1] ?? ''
  if (!block) throw new Error('docs/index.html must define const COMMANDS = [...]')
  return [...block.matchAll(/\bid:\s*'([^']+)'/g)].map((m) => m[1] ?? '')
}

const parsePresetCatalog = (html: string): Record<string, DocsPresetEntry> => {
  const match = html.match(
    /<script\b(?=[^>]*\bid=["']preset-catalog-data["'])(?=[^>]*\btype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/i
  )
  if (!match || typeof match[1] !== 'string') {
    throw new Error(
      'docs/index.html must define <script id="preset-catalog-data" type="application/json">'
    )
  }
  return JSON.parse(match[1].trim()) as Record<string, DocsPresetEntry>
}

const requireEntry = (catalog: Record<string, DocsPresetEntry>, id: string): DocsPresetEntry => {
  const entry = catalog[id]
  if (!entry) throw new Error(`Missing preset "${id}" in #preset-catalog-data`)
  return entry
}

const listDocsFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const fullPath = join(dir, entry)
    return statSync(fullPath).isDirectory() ? listDocsFiles(fullPath) : [fullPath]
  })

describe('GitHub Pages preset catalog sync', () => {
  const catalog = parsePresetCatalog(INDEX_HTML)

  it('lists the exact built-in preset IDs in canonical PUBLIC_CLI_CAPABILITIES order', () => {
    expect(Object.keys(catalog)).toEqual(Object.keys(PUBLIC_CLI_CAPABILITIES))
    expect(Object.keys(catalog)).toEqual(BUILTIN_PRESET_IDS)
    expect(Object.keys(catalog)).toEqual([
      'claude',
      'codex',
      'gemini',
      'kimi',
      'agy',
      'opencode',
      'qwen',
    ])
  })

  it('matches display_name, command, paste_style, session_capture, resume and permission_modes verbatim', () => {
    for (const id of BUILTIN_PRESET_IDS) {
      const caps = PUBLIC_CLI_CAPABILITIES[id]
      if (!caps) throw new Error(`Missing PUBLIC_CLI_CAPABILITIES["${id}"]`)
      const entry = requireEntry(catalog, id)
      expect(entry.id).toBe(id)
      expect(entry.display_name).toBe(caps.display_name)
      expect(entry.command).toBe(caps.command)
      expect(entry.paste_style).toBe(caps.paste_style)
      expect(entry.permission_modes).toEqual(caps.permission_modes)
      expect(entry.session_capture ?? null).toEqual(caps.session_capture ?? null)
      expect(entry.resume_example).toBe(
        [caps.command, ...(caps.resume_args?.('<session-id>') ?? [])].join(' ')
      )
      expect(entry.model_flag).toBe((caps.model_args?.('<model>') ?? []).join(' '))
      expect(entry.config_discovery.length).toBeGreaterThan(0)
    }
  })

  it('documents exact per-CLI mode counts and preferredPermissionMode fallbacks', () => {
    expect(requireEntry(catalog, 'claude').permission_modes.map((m) => m.id)).toEqual([
      'default',
      'auto',
      'plan',
      'full-access',
    ])
    expect(requireEntry(catalog, 'agy').permission_modes.map((m) => m.id)).toEqual([
      'default',
      'accept-edits',
      'auto',
      'plan',
      'full-access',
    ])
    expect(requireEntry(catalog, 'opencode').permission_modes).toEqual([
      { id: 'default', label: 'Default', args: [] },
    ])
    for (const id of ['codex', 'gemini', 'kimi', 'qwen']) {
      expect(requireEntry(catalog, id).permission_modes).toHaveLength(3)
    }
    for (const entry of Object.values(catalog)) {
      const expected = entry.id === 'opencode' ? 'default' : 'auto'
      expect(preferredPermissionMode(entry.permission_modes).id).toBe(expected)
    }
  })
})

describe('CLI & skill documentation accuracy', () => {
  it('keeps CLI USAGE, command registry, docs/index.html COMMANDS, and references/cli.md in sync', () => {
    expect(USAGE).not.toBe('')
    const usageCommands = extractUsageCommands(USAGE)
    expect(usageCommands.length).toBeGreaterThanOrEqual(19)
    expect(usageCommands).toEqual(expect.arrayContaining(['move', 'keys', 'respond', 'escalate']))

    const implementedHeads = new Set(Object.keys(COMMANDS))
    const docsCommands = extractDocsCommandIds(INDEX_HTML)
    expect(usageCommands).not.toContain('stop')
    expect(docsCommands).not.toContain('stop')
    expect(implementedHeads.has('stop')).toBe(false)
    expect(CLI_REF_MD).not.toMatch(/studio\s+stop(?:\s|$)/)
    for (const cmd of usageCommands) {
      const head = cmd.split(' ')[0]
      expect(
        implementedHeads.has(head ?? ''),
        `USAGE command "${cmd}" must have a CLI command handler`
      ).toBe(true)
      expect(docsCommands, `docs/index.html COMMANDS must document "${cmd}"`).toContain(cmd)
      expect(
        new RegExp(`studio\\s+${cmd}(?:\\s|$)`).test(CLI_REF_MD),
        `skills/agent-studio/references/cli.md must document "studio ${cmd}"`
      ).toBe(true)
    }
    for (const docId of docsCommands) {
      expect(usageCommands, `docs/index.html documents unknown command "${docId}"`).toContain(docId)
    }
  })

  it('uses progressive disclosure to references/ and keeps zero private hardcoding in skills/', () => {
    expect(SKILL_MD).toContain('[references/cli.md](references/cli.md)')
    expect(SKILL_MD).toContain('[references/supervision.md](references/supervision.md)')
    expect(SKILL_MD).not.toContain('## CLI Reference')

    const skillFiles = listDocsFiles(SKILL_DIR)
    expect(skillFiles.length).toBeGreaterThanOrEqual(3)
    for (const file of skillFiles) {
      const text = readFileSync(file, 'utf8')
      const rel = relative(REPO_ROOT, file)
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(text), `${rel} must not match ${pattern}`).toBe(false)
      }
      expect(text, `${rel} must not hardcode private harness wrappers`).not.toMatch(/\brecode\b/i)
    }
  })

  it('documents elastic topology roles, the 5-part brief, and Handoff-only naming', () => {
    expect(SKILL_MD).toContain('No startup prompt was injected')
    for (const part of [
      'Goal',
      'Inputs & Context',
      'Scope & Non-goals',
      'Verification',
      'Integration',
    ]) {
      expect(SKILL_MD).toContain(`**${part}**`)
    }
    expect(CLI_REF_MD).toContain('--root')
    expect(CLI_REF_MD).not.toContain('--role')
    const skillFiles = listDocsFiles(SKILL_DIR)
    for (const file of skillFiles) {
      const text = readFileSync(file, 'utf8')
      expect(text, `${file} must use Handoff-only naming`).not.toMatch(
        /切换\/接力|Switch\/Handoff/i
      )
    }
  })
})

const BINARY_DOC_EXTENSIONS = /\.(?:png|jpe?g|webp|gif|avif|ico|woff2?)$/i

describe('public docs clean-room hygiene', () => {
  it('contains zero local file paths or private network addresses across docs/', () => {
    const files = listDocsFiles(DOCS_DIR)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      if (BINARY_DOC_EXTENSIONS.test(file)) continue
      const text = readFileSync(file, 'utf8')
      const rel = relative(REPO_ROOT, file)
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(text), `${rel} must not match ${pattern}`).toBe(false)
      }
    }
  })
})
