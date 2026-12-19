import { describe, expect, it } from 'vitest'
import { groupSkillInstallTargets } from '../../src/renderer/src/components/settings/skill-install-targets.ts'
import type { SkillStatus } from '../../src/shared/types.ts'

const buildSkillTreeTargets = (root: string, commandExt?: 'md' | 'toml'): string[] => {
  const files = [
    `${root}/skills/agent-studio`,
    `${root}/skills/agent-studio/SKILL.md`,
    `${root}/skills/agent-studio/references/cli.md`,
    `${root}/skills/agent-studio/references/supervision.md`,
  ]
  if (commandExt) files.push(`${root}/commands/agent-studio.${commandExt}`)
  return files
}

const DEFAULT_TARGETS = [
  ...buildSkillTreeTargets('/Users/alice/.agents'),
  ...buildSkillTreeTargets('/Users/alice/.claude', 'md'),
  ...buildSkillTreeTargets('/Users/alice/.codex'),
  ...buildSkillTreeTargets('/Users/alice/.gemini', 'toml'),
]

const FULL_SKILL_STATUS: SkillStatus = {
  installed: true,
  up_to_date: true,
  targets: DEFAULT_TARGETS,
  installed_paths: DEFAULT_TARGETS,
  missing_paths: [],
  skill_hash: 'a1b2c3d4e5f6',
  auto_updated: true,
  last_sync_at: '2026-12-10T12:00:00.000Z',
  sync_errors: [],
  cli_shim: {
    bin_dir: '/Users/alice/.local/bin',
    up_to_date: true,
    installed_paths: ['/Users/alice/.local/bin/studio'],
    targets: ['/Users/alice/.local/bin/studio'],
    failures: [],
  },
}

describe('groupSkillInstallTargets', () => {
  it('returns an empty summary when status is missing', () => {
    expect(groupSkillInstallTargets(null)).toEqual({
      totalCount: 0,
      homeDir: null,
      directories: [],
      customGroup: null,
      cliRow: null,
      rawPaths: [],
    })
  })

  it('merges Skill trees and slash-command files into stable builtin rows plus CLI shim', () => {
    const summary = groupSkillInstallTargets(FULL_SKILL_STATUS)
    expect(summary.totalCount).toBe(5)
    expect(summary.customGroup).toBeNull()
    expect(summary.directories.map((row) => [row.label, row.displayPath, row.state])).toEqual([
      ['Claude', '~/.claude/skills/agent-studio', 'installed'],
      ['Codex', '~/.codex/skills/agent-studio', 'installed'],
      ['Gemini', '~/.gemini/skills/agent-studio', 'installed'],
      ['通用 Agents 目录', '~/.agents/skills/agent-studio', 'installed'],
    ])
    expect(summary.cliRow).toEqual({
      key: 'cli-shim',
      label: 'CLI 命令',
      path: '/Users/alice/.local/bin',
      displayPath: '~/.local/bin',
      state: 'synced',
    })
    expect(summary.rawPaths).toHaveLength(DEFAULT_TARGETS.length + 1)
    expect(summary.rawPaths.at(-1)).toBe('/Users/alice/.local/bin')
  })

  it('includes Antigravity as its own builtin row only when present', () => {
    const targets = [
      ...DEFAULT_TARGETS,
      ...buildSkillTreeTargets('/Users/alice/.gemini/antigravity-cli'),
    ]
    const summary = groupSkillInstallTargets({
      ...FULL_SKILL_STATUS,
      targets,
      installed_paths: targets,
    })
    expect(summary.totalCount).toBe(6)
    expect(summary.directories[3]).toMatchObject({
      label: 'Antigravity',
      displayPath: '~/.gemini/antigravity-cli/skills/agent-studio',
    })
  })

  it('normalizes Windows backslash paths for grouping, display, and error matching', () => {
    const winTargets = [
      ...buildSkillTreeTargets('C:\\Users\\carol\\.claude', 'md'),
      ...buildSkillTreeTargets('C:\\Users\\carol\\.codex'),
    ]
    const summary = groupSkillInstallTargets({
      ...FULL_SKILL_STATUS,
      targets: winTargets,
      installed_paths: winTargets.filter((p) => !p.startsWith('C:\\Users\\carol\\.codex')),
      sync_errors: [
        { path: 'C:\\Users\\carol\\.codex\\skills\\agent-studio\\SKILL.md', error: 'EPERM' },
      ],
      cli_shim: {
        ...FULL_SKILL_STATUS.cli_shim,
        bin_dir: 'C:\\Users\\carol\\.local\\bin',
      },
    })
    expect(summary.totalCount).toBe(3)
    expect(summary.customGroup).toBeNull()
    expect(summary.directories.map((row) => [row.label, row.displayPath, row.state])).toEqual([
      ['Claude', '~/.claude/skills/agent-studio', 'installed'],
      ['Codex', '~/.codex/skills/agent-studio', 'failed'],
    ])
    expect(summary.cliRow?.displayPath).toBe('~/.local/bin')
  })

  it('buckets non-default HOME roots (including isolated .claude homes) as custom Alias dirs', () => {
    const customA = buildSkillTreeTargets('/opt/cli-wrappers/work/.claude', 'md')
    const customB = buildSkillTreeTargets('/Users/alice/.config/custom-cli')
    const targets = [...DEFAULT_TARGETS, ...customB, ...customA]
    const summary = groupSkillInstallTargets({
      ...FULL_SKILL_STATUS,
      targets,
      installed_paths: [...DEFAULT_TARGETS, ...customA],
    })
    expect(summary.directories).toHaveLength(4)
    expect(summary.totalCount).toBe(7)
    expect(summary.customGroup?.title).toBe('自定义 Alias 目录（2 个）')
    expect(summary.customGroup?.rows.map((row) => [row.displayPath, row.state])).toEqual([
      ['/opt/cli-wrappers/work/.claude/skills/agent-studio', 'installed'],
      ['~/.config/custom-cli/skills/agent-studio', 'pending'],
    ])
  })

  it('marks missing or outdated directories as pending and sync or CLI errors as failed', () => {
    const outdated = groupSkillInstallTargets({ ...FULL_SKILL_STATUS, up_to_date: false })
    expect(outdated.directories.every((row) => row.state === 'pending')).toBe(true)

    const missingCodex = groupSkillInstallTargets({
      ...FULL_SKILL_STATUS,
      installed_paths: DEFAULT_TARGETS.filter((p) => !p.startsWith('/Users/alice/.codex/')),
    })
    expect(missingCodex.directories.map((row) => row.state)).toEqual([
      'installed',
      'pending',
      'installed',
      'installed',
    ])

    const failing = groupSkillInstallTargets({
      ...FULL_SKILL_STATUS,
      sync_errors: [
        { path: '/Users/alice/.claude/commands/agent-studio.md', error: 'EACCES' },
        { path: '/Users/alice/.gemini/skills', error: 'EACCES' },
      ],
      cli_shim: {
        ...FULL_SKILL_STATUS.cli_shim,
        up_to_date: false,
        failures: [{ path: '/Users/alice/.local/bin/studio', error: 'EPERM' }],
      },
    })
    expect(failing.directories.map((row) => row.state)).toEqual([
      'failed',
      'installed',
      'failed',
      'installed',
    ])
    expect(failing.cliRow?.state).toBe('failed')
  })

  it('recognizes builtin roots under custom HOME and /root via antigravity-cli anchor', () => {
    for (const home of ['/private/tmp/sandbox/home', '/root']) {
      const targets = [
        ...buildSkillTreeTargets(`${home}/.agents`),
        ...buildSkillTreeTargets(`${home}/.claude`, 'md'),
        ...buildSkillTreeTargets(`${home}/.codex`),
        ...buildSkillTreeTargets(`${home}/.gemini`, 'toml'),
        ...buildSkillTreeTargets(`${home}/.gemini/antigravity-cli`),
        ...buildSkillTreeTargets('/private/tmp/sandbox/alias-codex'),
        ...buildSkillTreeTargets('/private/tmp/sandbox/alias-home/.claude', 'md'),
      ]
      const summary = groupSkillInstallTargets({
        ...FULL_SKILL_STATUS,
        targets,
        installed_paths: targets,
        cli_shim: { ...FULL_SKILL_STATUS.cli_shim, bin_dir: '/tmp/isolated/.agent-studio/bin' },
      })
      expect(summary.homeDir).toBe(home)
      expect(summary.directories.map((row) => [row.label, row.displayPath])).toEqual([
        ['Claude', '~/.claude/skills/agent-studio'],
        ['Codex', '~/.codex/skills/agent-studio'],
        ['Gemini', '~/.gemini/skills/agent-studio'],
        ['Antigravity', '~/.gemini/antigravity-cli/skills/agent-studio'],
        ['通用 Agents 目录', '~/.agents/skills/agent-studio'],
      ])
      expect(summary.customGroup?.title).toBe('自定义 Alias 目录（2 个）')
      expect(summary.customGroup?.rows.map((row) => row.displayPath)).toEqual([
        '/private/tmp/sandbox/alias-codex/skills/agent-studio',
        '/private/tmp/sandbox/alias-home/.claude/skills/agent-studio',
      ])
    }
  })

  it('keeps builtin grouping when AGENT_STUDIO_HOME is isolated away from HOME', () => {
    const summary = groupSkillInstallTargets({
      ...FULL_SKILL_STATUS,
      cli_shim: { ...FULL_SKILL_STATUS.cli_shim, bin_dir: '/tmp/isolated-home/.agent-studio/bin' },
    })
    expect(summary.homeDir).toBe('/Users/alice')
    expect(summary.customGroup).toBeNull()
    expect(summary.directories.map((row) => row.label)).toEqual([
      'Claude',
      'Codex',
      'Gemini',
      '通用 Agents 目录',
    ])
    expect(summary.cliRow?.displayPath).toBe('/tmp/isolated-home/.agent-studio/bin')
  })
})
