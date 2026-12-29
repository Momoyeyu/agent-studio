import { describe, expect, it } from 'vitest'
import {
  type AliasFormState,
  aliasFormFromPreset,
  collectSkillSyncFailures,
  createEmptyAliasForm,
  DEFAULT_AUTO_SLEEP_IDLE_MINUTES,
  filterSettingsSections,
  formatAutoSleepIdleMinutes,
  formatRecoveryPhaseLabel,
  formatSkillHashLabel,
  getSettingsSection,
  hasSkillSyncFailure,
  isAliasFormDirty,
  isSettingsSectionId,
  isSkillStartupPromptEnabled,
  isSkillSyncHealthy,
  normalizeAutoSleepIdleMinutes,
  parseAutoSleepMinutesInput,
  resolveAutoSleepMinutesCommit,
  SETTINGS_SECTION_IDS,
  SETTINGS_SECTIONS,
  serializeSkillStartupPromptEnabled,
  shortenHomePath,
  validateAliasForm,
} from '../../src/renderer/src/components/settings/settings-sections.ts'
import { splitCommandLine } from '../../src/shared/presets.ts'
import type { SkillStatus } from '../../src/shared/types.ts'

const SAMPLE_PRESETS = [
  { id: 'claude', is_builtin: true, base_preset_id: null },
  { id: 'codex', is_builtin: true, base_preset_id: null },
  { id: 'team-lead', is_builtin: false, base_preset_id: 'claude' },
]

describe('settings section registry', () => {
  it('exposes the nine sections in stable order with unique IDs and metadata', () => {
    expect(SETTINGS_SECTION_IDS).toEqual([
      'general',
      'appearance',
      'terminal',
      'voice',
      'presets',
      'llm',
      'recovery',
      'archived-tasks',
      'about',
    ])
    expect(new Set(SETTINGS_SECTION_IDS).size).toBe(9)
    for (const section of SETTINGS_SECTIONS) {
      expect(section.label.length).toBeGreaterThan(0)
      expect(section.subtitle.length).toBeGreaterThan(0)
      expect(section.keywords.length).toBeGreaterThan(0)
    }
    expect(SETTINGS_SECTIONS.filter((s) => s.group === null).map((s) => s.id)).toEqual(['about'])
  })

  it('validates section IDs and falls back to general for unknown IDs', () => {
    expect(isSettingsSectionId('presets')).toBe(true)
    expect(isSettingsSectionId('llm')).toBe(true)
    expect(isSettingsSectionId('voice')).toBe(true)
    expect(isSettingsSectionId('notifications')).toBe(false)
    expect(isSettingsSectionId(null)).toBe(false)
    expect(getSettingsSection('recovery').label).toBe('启动与恢复')
  })

  it('registers 模型服务 as generic BYOK metadata with zero voice wording', () => {
    const llm = getSettingsSection('llm')
    expect(llm.label).toBe('模型服务')
    expect(llm.group).toBe('Agent 与 CLI')
    expect(llm.subtitle).toBe('配置你自己的 OpenAI 兼容模型服务')
    for (const term of [
      'llm',
      'byok',
      'api',
      'key',
      'openai',
      'base url',
      'model',
      '模型',
      '接口',
      '密钥',
    ]) {
      expect(llm.keywords.map((k) => k.toLowerCase())).toContain(term)
    }
    const haystack = [llm.label, llm.subtitle, ...llm.keywords].join(' ').toLowerCase()
    expect(haystack).not.toMatch(/voice|asr|speech|polish|语音|听写|识别|润色/)
  })

  it('registers 语音输入 in 偏好 with voice keywords', () => {
    const voice = getSettingsSection('voice')
    expect(voice.label).toBe('语音输入')
    expect(voice.group).toBe('偏好')
    expect(voice.subtitle).toBe('本地离线语音识别与可选润色')
    for (const term of ['voice', 'asr', 'speech', 'polish', '语音', '识别', '润色', '听写']) {
      expect(voice.keywords.map((k) => k.toLowerCase())).toContain(term)
    }
  })
})

describe('settings search filtering', () => {
  it('returns all sections for empty or whitespace-only queries', () => {
    expect(filterSettingsSections('')).toHaveLength(9)
    expect(filterSettingsSections('   ')).toHaveLength(9)
  })

  it('matches Chinese labels and case-insensitive keywords', () => {
    expect(filterSettingsSections('别名').map((s) => s.id)).toEqual(['presets'])
    expect(filterSettingsSections('快捷键').map((s) => s.id)).toEqual(['terminal'])
    expect(filterSettingsSections('THEME').map((s) => s.id)).toEqual(['appearance'])
    expect(filterSettingsSections('不存在的设置').length).toBe(0)
  })

  it('finds 模型服务 by BYOK, OpenAI, key and Chinese keywords', () => {
    for (const query of ['byok', 'BYOK', 'openai', 'base url', 'llm', '密钥', '模型服务']) {
      expect(filterSettingsSections(query).map((s) => s.id)).toContain('llm')
    }
    expect(filterSettingsSections('byok').map((s) => s.id)).toEqual(['llm'])
  })

  it('finds 语音输入 by voice, ASR, polish and Chinese keywords', () => {
    for (const query of ['voice', 'asr', 'speech', 'polish', '听写', '润色', '语音输入']) {
      expect(filterSettingsSections(query).map((s) => s.id)).toContain('voice')
    }
    expect(filterSettingsSections('voice').map((s) => s.id)).toEqual(['voice'])
  })
})

describe('auto sleep idle minutes', () => {
  it('makes the recovery section searchable by auto-sleep terms', () => {
    expect(filterSettingsSections('休眠').map((s) => s.id)).toEqual(['recovery'])
    expect(filterSettingsSections('sleep').map((s) => s.id)).toEqual(['recovery'])
  })

  it('defaults missing, negative, NaN, or infinite values to 10 minutes while preserving 0 and decimals', () => {
    expect(DEFAULT_AUTO_SLEEP_IDLE_MINUTES).toBe(10)
    expect(normalizeAutoSleepIdleMinutes(undefined)).toBe(10)
    expect(normalizeAutoSleepIdleMinutes(null)).toBe(10)
    expect(normalizeAutoSleepIdleMinutes(Number.NaN)).toBe(10)
    expect(normalizeAutoSleepIdleMinutes(Number.POSITIVE_INFINITY)).toBe(10)
    expect(normalizeAutoSleepIdleMinutes(-1)).toBe(10)
    expect(normalizeAutoSleepIdleMinutes(-0.5, 3)).toBe(3)
    expect(normalizeAutoSleepIdleMinutes(0)).toBe(0)
    expect(normalizeAutoSleepIdleMinutes(0.5)).toBe(0.5)
    expect(normalizeAutoSleepIdleMinutes(30)).toBe(30)
  })

  it('parses non-negative decimal minutes including 0 (off) and 0.5 (30s QA probe)', () => {
    expect(parseAutoSleepMinutesInput('0')).toBe(0)
    expect(parseAutoSleepMinutesInput(' 10 ')).toBe(10)
    expect(parseAutoSleepMinutesInput('0.5')).toBe(0.5)
    expect(parseAutoSleepMinutesInput('0.5')! * 60).toBe(30)
    expect(parseAutoSleepMinutesInput('.5')).toBe(0.5)
    expect(parseAutoSleepMinutesInput('15.25')).toBe(15.25)
    expect(parseAutoSleepMinutesInput('10.')).toBe(10)
  })

  it('rejects negative, empty, non-decimal, or overflowing input so invalid values are never persisted', () => {
    for (const raw of [
      '',
      '   ',
      '-1',
      '-0.5',
      'abc',
      'NaN',
      'Infinity',
      '1e3',
      '0x10',
      '1,5',
      '9'.repeat(400),
    ]) {
      expect(parseAutoSleepMinutesInput(raw)).toBeNull()
      expect(resolveAutoSleepMinutesCommit(raw, 10)).toEqual({
        minutes: 10,
        draft: '10',
        shouldSave: false,
      })
    }
  })

  it('commits valid changes, skips unchanged values, and reverts invalid drafts to the current setting', () => {
    expect(resolveAutoSleepMinutesCommit('0', 10)).toEqual({
      minutes: 0,
      draft: '0',
      shouldSave: true,
    })
    expect(resolveAutoSleepMinutesCommit('0.50', 10)).toEqual({
      minutes: 0.5,
      draft: '0.5',
      shouldSave: true,
    })
    expect(resolveAutoSleepMinutesCommit('10.0', 10).shouldSave).toBe(false)
    expect(resolveAutoSleepMinutesCommit('10', undefined).shouldSave).toBe(false)
    expect(resolveAutoSleepMinutesCommit('', 0.5)).toEqual({
      minutes: 0.5,
      draft: '0.5',
      shouldSave: false,
    })
  })

  it('formats settings values for the compact numeric input', () => {
    expect(formatAutoSleepIdleMinutes(undefined)).toBe('10')
    expect(formatAutoSleepIdleMinutes(-2)).toBe('10')
    expect(formatAutoSleepIdleMinutes(0)).toBe('0')
    expect(formatAutoSleepIdleMinutes(0.5)).toBe('0.5')
  })
})

describe('skill startup prompt preference', () => {
  it('defaults to enabled unless explicitly dismissed and round-trips cleanly', () => {
    expect(isSkillStartupPromptEnabled(null)).toBe(true)
    expect(isSkillStartupPromptEnabled('1')).toBe(false)
    expect(isSkillStartupPromptEnabled('0')).toBe(true)
    expect(isSkillStartupPromptEnabled(serializeSkillStartupPromptEnabled(true))).toBe(true)
    expect(isSkillStartupPromptEnabled(serializeSkillStartupPromptEnabled(false))).toBe(false)
  })
})

describe('path and recovery phase formatting', () => {
  it('shortens POSIX and Windows home directories while leaving other paths intact', () => {
    expect(shortenHomePath('/Users/alice/.claude/skills/agent-studio')).toBe(
      '~/.claude/skills/agent-studio'
    )
    expect(shortenHomePath('/home/bob/.agents/skills')).toBe('~/.agents/skills')
    expect(shortenHomePath('C:\\Users\\carol\\.claude\\skills')).toBe('~\\.claude\\skills')
    expect(shortenHomePath('/opt/shared/skill')).toBe('/opt/shared/skill')
  })

  it('labels every recovery phase', () => {
    expect(formatRecoveryPhaseLabel('idle')).toBe('空闲')
    expect(formatRecoveryPhaseLabel('running')).toBe('正在恢复')
    expect(formatRecoveryPhaseLabel('completed')).toBe('已完成')
    expect(formatRecoveryPhaseLabel('cancelled')).toBe('已取消')
    expect(formatRecoveryPhaseLabel(null)).toBe('空闲')
  })
})

describe('alias form state and validation', () => {
  it('tracks dirty state for create and edit forms, ignoring surrounding whitespace', () => {
    const empty = createEmptyAliasForm()
    expect(isAliasFormDirty(empty, empty)).toBe(false)
    expect(isAliasFormDirty({ ...empty, command: '  claude  ' }, empty)).toBe(true)
    expect(isAliasFormDirty(null, empty)).toBe(false)

    const existing = aliasFormFromPreset({
      id: 'team-lead',
      display_name: 'Team Lead',
      base_preset_id: 'claude',
      command: 'claude',
      args: ['--model', 'claude sonnet'],
    })
    expect(isAliasFormDirty(existing, existing)).toBe(false)
    const edited: AliasFormState = { ...existing, displayName: 'Lead Agent' }
    expect(isAliasFormDirty(edited, existing)).toBe(true)
    expect(isAliasFormDirty({ ...edited, displayName: '  Team Lead  ' }, existing)).toBe(false)
  })

  it('round-trips quoted command arguments through the edit form', () => {
    const form = aliasFormFromPreset({
      id: 'my-alias',
      display_name: 'My Alias',
      base_preset_id: 'codex',
      command: 'codex',
      args: ['--config', 'profile="my profile"'],
    })
    const tokens = splitCommandLine(form.command)
    expect(tokens).toEqual(['codex', '--config', 'profile="my profile"'])
  })

  it('rejects invalid, builtin, or duplicate IDs and empty commands', () => {
    const base = { ...createEmptyAliasForm(), command: 'claude --model sonnet' }
    expect(validateAliasForm({ ...base, id: '' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, id: '-bad' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, id: 'bad id' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, id: 'claude' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, id: 'team-lead' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, id: 'ok-id', command: '   ' }, SAMPLE_PRESETS).ok).toBe(
      false
    )
  })

  it('rejects self-inheritance, unknown bases, and nested alias bases', () => {
    const base = { ...createEmptyAliasForm(), id: 'worker-1', command: 'claude' }
    expect(validateAliasForm({ ...base, basePresetId: 'worker-1' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, basePresetId: 'missing' }, SAMPLE_PRESETS).ok).toBe(false)
    expect(validateAliasForm({ ...base, basePresetId: 'team-lead' }, SAMPLE_PRESETS).ok).toBe(false)
  })

  it('builds a valid upsert payload and permits keeping the same ID while editing', () => {
    const form: AliasFormState = {
      editingId: 'team-lead',
      id: 'team-lead',
      displayName: '   ',
      basePresetId: 'claude',
      command: 'claude --model "sonnet 4"',
    }
    const result = validateAliasForm(form, SAMPLE_PRESETS)
    expect(result).toEqual({
      ok: true,
      input: {
        id: 'team-lead',
        display_name: 'team-lead',
        base_preset_id: 'claude',
        command: 'claude',
        args: ['--model', 'sonnet 4'],
      },
    })
  })
})

const HEALTHY_SKILL_STATUS: SkillStatus = {
  installed: true,
  up_to_date: true,
  installed_paths: ['/Users/alice/.claude/skills/agent-studio'],
  missing_paths: [],
  targets: ['/Users/alice/.claude/skills/agent-studio'],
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

describe('skill and CLI auto-sync status helpers', () => {
  it('treats missing status and healthy status as non-failing', () => {
    expect(hasSkillSyncFailure(null)).toBe(false)
    expect(hasSkillSyncFailure(undefined)).toBe(false)
    expect(hasSkillSyncFailure(HEALTHY_SKILL_STATUS)).toBe(false)
    expect(isSkillSyncHealthy(null)).toBe(false)
    expect(isSkillSyncHealthy(HEALTHY_SKILL_STATUS)).toBe(true)
    expect(collectSkillSyncFailures(HEALTHY_SKILL_STATUS)).toEqual([])
  })

  it('flags Skill sync_errors even when Skill files appear up to date', () => {
    const status: SkillStatus = {
      ...HEALTHY_SKILL_STATUS,
      sync_errors: [{ path: '/Users/alice/.codex/skills/agent-studio', error: 'EACCES: denied' }],
    }
    expect(hasSkillSyncFailure(status)).toBe(true)
    expect(isSkillSyncHealthy(status)).toBe(false)
    expect(collectSkillSyncFailures(status)).toEqual([
      { path: '/Users/alice/.codex/skills/agent-studio', error: 'EACCES: denied' },
    ])
  })

  it('flags outdated CLI shim and falls back to bin_dir when no explicit error is reported', () => {
    const status: SkillStatus = {
      ...HEALTHY_SKILL_STATUS,
      cli_shim: { ...HEALTHY_SKILL_STATUS.cli_shim, up_to_date: false },
    }
    expect(hasSkillSyncFailure(status)).toBe(true)
    expect(isSkillSyncHealthy(status)).toBe(false)
    expect(collectSkillSyncFailures(status)).toEqual([
      { path: '/Users/alice/.local/bin', error: 'CLI shim 尚未同步到最新版本' },
    ])
  })

  it('merges and deduplicates Skill and CLI shim failures in stable order', () => {
    const shared = { path: '/Users/alice/.local/bin/studio', error: 'EPERM' }
    const status: SkillStatus = {
      ...HEALTHY_SKILL_STATUS,
      sync_errors: [{ path: '/Users/alice/.claude/skills/agent-studio', error: 'EACCES' }, shared],
      cli_shim: {
        ...HEALTHY_SKILL_STATUS.cli_shim,
        up_to_date: false,
        failures: [shared, { path: '/opt/homebrew/bin/studio', error: 'EACCES' }],
      },
    }
    expect(collectSkillSyncFailures(status)).toEqual([
      { path: '/Users/alice/.claude/skills/agent-studio', error: 'EACCES' },
      shared,
      { path: '/opt/homebrew/bin/studio', error: 'EACCES' },
    ])
  })

  it('distinguishes an outdated Skill without sync errors from a hard sync failure', () => {
    const outdated: SkillStatus = { ...HEALTHY_SKILL_STATUS, up_to_date: false }
    expect(hasSkillSyncFailure(outdated)).toBe(false)
    expect(isSkillSyncHealthy(outdated)).toBe(false)
  })

  it('formats the Skill hash label and handles blank hashes', () => {
    expect(formatSkillHashLabel('a1b2c3d4')).toBe('Skill hash: a1b2c3d4')
    expect(formatSkillHashLabel('  deadbeef  ')).toBe('Skill hash: deadbeef')
    expect(formatSkillHashLabel('')).toBe('Skill hash: 未知')
    expect(formatSkillHashLabel(null)).toBe('Skill hash: 未知')
  })
})
