import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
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
const UI_HTML = readFileSync(join(DOCS_DIR, 'ui', 'index.html'), 'utf8')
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

  it('renders the alias builder and capability matrix directly from the JSON catalog', () => {
    expect(INDEX_HTML).toContain("JSON.parse($('#preset-catalog-data').textContent)")
    expect(INDEX_HTML).toContain('id="preset-matrix-body"')
    expect(INDEX_HTML).not.toContain('const PRESETS = {\n        codex:')
  })
})

describe('CLI & skill documentation accuracy', () => {
  const cliSource = readFileSync(join(REPO_ROOT, 'src', 'cli', 'studio.ts'), 'utf8')

  it('keeps studio.ts USAGE, switch cases, docs/index.html COMMANDS, and references/cli.md in sync', () => {
    const usage = cliSource.match(/const USAGE = `([\s\S]*?)`/)?.[1] ?? ''
    expect(usage).not.toBe('')
    const usageCommands = extractUsageCommands(usage)
    expect(usageCommands.length).toBeGreaterThanOrEqual(19)
    expect(usageCommands).toEqual(expect.arrayContaining(['move', 'keys', 'respond', 'escalate']))

    const implementedHeads = new Set([...cliSource.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]))
    const docsCommands = extractDocsCommandIds(INDEX_HTML)
    for (const cmd of usageCommands) {
      const head = cmd.split(' ')[0]
      expect(
        implementedHeads.has(head ?? ''),
        `USAGE command "${cmd}" must have a switch case in studio.ts`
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

  it('keeps SKILL.md concise with progressive disclosure to references/ and zero private hardcoding', () => {
    expect(SKILL_MD.trim().split('\n').length).toBeLessThanOrEqual(90)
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

  it('contains zero residual flat permission-mode copy', () => {
    const outdatedFlatCopy =
      'Modes: default (normal approvals), auto (auto-accept routine edits), full-access (bypass sandbox).'
    expect(INDEX_HTML).not.toContain(outdatedFlatCopy)
    expect(INDEX_HTML).toContain('default | auto | plan | accept-edits | full-access')
  })

  it('preserves the animated 4-tab sliding pill bar and seamless embedded UI Kit contract', () => {
    for (const tab of ['product', 'workflow', 'cli', 'ui']) {
      expect(INDEX_HTML).toContain(`id="tab-${tab}"`)
      expect(INDEX_HTML).toContain(`id="panel-${tab}"`)
    }
    expect(INDEX_HTML).toContain('class="tab-indicator"')
    expect(INDEX_HTML).toContain('./ui/index.html?embed=1')
    expect(INDEX_HTML).toContain('as-ui-route')
    expect(INDEX_HTML).toContain('as-ui-navigate')
    expect(UI_HTML).toContain("get('embed') === '1'")
    expect(UI_HTML).toContain("savedTheme : 'light'")
    expect(UI_HTML).toContain('agent-studio-ui-theme')
  })

  it('documents the upgraded spacious @agent-studio/ui component scale', () => {
    for (const token of ['32px', '40px', '44px', '36px', '38px', '520px', '17px', '14px']) {
      expect(UI_HTML).toContain(token)
    }
    for (const sourceBadge of ['config', 'recent', 'builtin']) {
      expect(UI_HTML).toContain(`.combo-badge.${sourceBadge}`)
      expect(UI_HTML).toContain(`source: '${sourceBadge}'`)
    }
    expect(UI_HTML).toContain('data-action="combo-clear"')
  })
})

describe('public docs hygiene & branding', () => {
  it('contains zero local file paths or private network addresses across docs/', () => {
    const files = listDocsFiles(DOCS_DIR)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const rel = relative(REPO_ROOT, file)
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(text), `${rel} must not match ${pattern}`).toBe(false)
      }
    }
  })

  it('uses the unified Atelier Floating Plates brand emblem across docs/ pages', () => {
    const workflowHtml = readFileSync(join(DOCS_DIR, 'workflow.html'), 'utf8')
    for (const [name, html] of [
      ['docs/index.html', INDEX_HTML],
      ['docs/ui/index.html', UI_HTML],
      ['docs/workflow.html', workflowHtml],
    ] as const) {
      expect(html, `${name} should include the Atelier obsidian favicon`).toContain('%231E273B')
      expect(html, `${name} should not keep the old 3-box outline favicon`).not.toContain(
        'M14 10.5V16.5M6.5 16.5H21.5'
      )
    }
  })
})
