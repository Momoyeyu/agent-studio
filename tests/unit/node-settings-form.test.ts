import { describe, expect, it } from 'vitest'
import {
  buildNodeSettingsPatch,
  hasLaunchConfigChanges,
  isNodeKeepAwake,
  resolveHandoffInitialModel,
  resolveModelBadgeSummary,
  resolveSessionModelSendGuard,
  resolveStartupDefaultModel,
  resolveTopologyRole,
  startupCommandSpecifiesModel,
  supportsSessionModelSlashCommand,
  topologyRoleLabel,
} from '../../src/renderer/src/node-settings-form.ts'
import type { AgentNode, CommandPreset } from '../../src/shared/types.ts'

const claudePreset: CommandPreset = {
  id: 'claude',
  base_preset_id: null,
  display_name: 'Claude Code',
  command: 'claude',
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
}

const codexPreset: CommandPreset = {
  ...claudePreset,
  id: 'codex',
  display_name: 'Codex',
  command: 'codex',
}

const geminiPreset: CommandPreset = {
  ...claudePreset,
  id: 'gemini',
  display_name: 'Gemini',
  command: 'gemini',
}

const presets = [claudePreset, codexPreset, geminiPreset]

const makeNode = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: 'n-1',
  task_id: 't-1',
  parent_id: null,
  name: 'worker',
  role: 'worker',
  emoji: null,
  preset_id: 'claude',
  model: 'sonnet',
  detected_model: null,
  detected_model_source: null,
  mode: 'auto',
  startup_command: null,
  cwd: '/tmp/project',
  status: 'idle',
  session_id: null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

describe('topology role', () => {
  it('derives leader from children even if stored role is stale, and labels roles plainly', () => {
    expect(resolveTopologyRole(makeNode({ role: 'worker' }), true)).toBe('leader')
    expect(resolveTopologyRole(makeNode({ role: 'leader' }), false)).toBe('leader')
    expect(resolveTopologyRole(makeNode({ role: 'worker' }), false)).toBe('worker')
    expect(topologyRoleLabel('leader')).toBe('Leader')
    expect(topologyRoleLabel('worker')).toBe('Worker')
  })
})

describe('model badge summary', () => {
  it('prefers session-detected model and explains divergence from startup default', () => {
    const node = makeNode({
      model: 'sonnet',
      detected_model: 'claude-opus-4-6',
      detected_model_source: 'session',
    })
    const summary = resolveModelBadgeSummary(node, claudePreset, presets)
    expect(summary.display.model).toBe('claude-opus-4-6')
    expect(summary.sessionModel).toBe('claude-opus-4-6')
    expect(summary.startupDefault).toBe('sonnet')
    expect(summary.explanation).toBe('当前会话：claude-opus-4-6 · 启动默认：sonnet')
  })

  it('omits divergence explanation when session matches startup default or has not reported yet', () => {
    const matching = makeNode({
      model: 'sonnet',
      detected_model: 'sonnet',
      detected_model_source: 'session',
    })
    expect(resolveModelBadgeSummary(matching, claudePreset, presets).explanation).toBeNull()
    const noSession = makeNode({ model: null })
    const summary = resolveModelBadgeSummary(noSession, claudePreset, presets)
    expect(summary.startupLabel).toBe('CLI 默认')
    expect(summary.explanation).toBeNull()
  })

  it('treats --model in startup command as the startup default', () => {
    const node = makeNode({ model: 'sonnet', startup_command: 'claude --model opus' })
    expect(resolveStartupDefaultModel(node, claudePreset, presets)).toBe('opus')
    expect(startupCommandSpecifiesModel(node.startup_command, 'claude')).toBe(true)
    expect(startupCommandSpecifiesModel('claude', 'claude')).toBe(false)
  })
})

describe('handoff initial model', () => {
  it('keeps node model for same-CLI handoff and clears it when target CLI differs', () => {
    const node = makeNode({ preset_id: 'claude', model: 'claude-sonnet-4-6' })
    expect(resolveHandoffInitialModel(node, 'claude')).toBe('claude-sonnet-4-6')
    expect(resolveHandoffInitialModel(node, 'codex')).toBe('')
  })
})

describe('node settings patch', () => {
  it('normalizes identity fields and lets a custom startup command own model and mode', () => {
    expect(
      buildNodeSettingsPatch({
        name: '  reviewer  ',
        emoji: ' 🧭 ',
        presetId: 'claude',
        model: ' sonnet ',
        mode: 'auto',
        startupCommand: '   ',
        keepAwake: false,
      })
    ).toEqual({
      name: 'reviewer',
      emoji: '🧭',
      preset_id: 'claude',
      model: 'sonnet',
      mode: 'auto',
      startup_command: null,
      keep_awake: false,
    })

    expect(
      buildNodeSettingsPatch({
        name: 'reviewer',
        emoji: '',
        presetId: 'claude',
        model: 'sonnet',
        mode: 'plan',
        startupCommand: ' claude --model opus ',
        keepAwake: true,
      })
    ).toEqual({
      name: 'reviewer',
      emoji: null,
      preset_id: 'claude',
      model: null,
      mode: 'default',
      startup_command: 'claude --model opus',
      keep_awake: true,
    })
  })

  it('detects launch config changes only when launch fields differ', () => {
    const node = makeNode()
    const unchanged = buildNodeSettingsPatch({
      name: 'renamed',
      emoji: '',
      presetId: node.preset_id,
      model: node.model ?? '',
      mode: node.mode,
      startupCommand: '',
      keepAwake: isNodeKeepAwake(node),
    })
    expect(hasLaunchConfigChanges(node, unchanged)).toBe(false)
    expect(hasLaunchConfigChanges(node, { ...unchanged, model: 'opus' })).toBe(true)
    expect(hasLaunchConfigChanges(node, { ...unchanged, mode: 'plan' })).toBe(true)
    expect(hasLaunchConfigChanges(node, { ...unchanged, preset_id: 'codex' })).toBe(true)
  })

  it('includes launch fields when given and omits them otherwise', () => {
    const baseDraft = {
      name: 'worker',
      emoji: '',
      presetId: 'claude',
      model: 'sonnet',
      mode: 'auto' as const,
      startupCommand: '',
      keepAwake: false,
    }
    const withoutLaunch = buildNodeSettingsPatch(baseDraft)
    expect('effort' in withoutLaunch).toBe(false)
    expect('swarm' in withoutLaunch).toBe(false)

    const emptyLaunch = buildNodeSettingsPatch({ ...baseDraft, launch: {} })
    expect('effort' in emptyLaunch).toBe(false)
    expect('swarm' in emptyLaunch).toBe(false)

    expect(
      buildNodeSettingsPatch({ ...baseDraft, launch: { effort: 'high', swarm: false } })
    ).toMatchObject({ model: 'sonnet', effort: 'high', swarm: false })

    expect(
      buildNodeSettingsPatch({
        ...baseDraft,
        startupCommand: 'claude --effort max',
        launch: { effort: null, swarm: null },
      })
    ).toMatchObject({
      model: null,
      mode: 'default',
      startup_command: 'claude --effort max',
      effort: null,
      swarm: null,
    })
  })

  it('treats effort or swarm alone as a launch config change', () => {
    const node = makeNode({ effort: null, swarm: null })
    const baseDraft = {
      name: node.name,
      emoji: '',
      presetId: node.preset_id,
      model: node.model ?? '',
      mode: node.mode,
      startupCommand: '',
      keepAwake: isNodeKeepAwake(node),
    }
    const unchanged = buildNodeSettingsPatch(baseDraft)
    expect(hasLaunchConfigChanges(node, unchanged)).toBe(false)
    expect(hasLaunchConfigChanges(node, { ...unchanged, effort: 'high' })).toBe(true)
    expect(hasLaunchConfigChanges(node, { ...unchanged, effort: null })).toBe(true)
    expect(hasLaunchConfigChanges(node, { ...unchanged, swarm: true })).toBe(true)
    expect(hasLaunchConfigChanges(node, { ...unchanged, swarm: false })).toBe(true)
    expect(hasLaunchConfigChanges(node, { ...unchanged, swarm: null })).toBe(true)
    expect(
      hasLaunchConfigChanges(
        node,
        buildNodeSettingsPatch({ ...baseDraft, launch: { effort: 'low' } })
      )
    ).toBe(true)
    expect(
      hasLaunchConfigChanges(
        node,
        buildNodeSettingsPatch({ ...baseDraft, launch: { swarm: true } })
      )
    ).toBe(true)
  })
})

describe('keep awake node setting', () => {
  it('loads keep_awake=1 as checked and defaults missing or zero values to unchecked', () => {
    expect(isNodeKeepAwake(makeNode({ keep_awake: 1 }))).toBe(true)
    expect(isNodeKeepAwake(makeNode({ keep_awake: 0 }))).toBe(false)
    expect(isNodeKeepAwake(makeNode({ keep_awake: undefined }))).toBe(false)
  })

  it('preserves keep_awake on rename-only saves without triggering a launch restart', () => {
    const awakeNode = makeNode({ keep_awake: 1 })
    const renamePatch = buildNodeSettingsPatch({
      name: 'renamed-worker',
      emoji: '',
      presetId: awakeNode.preset_id,
      model: awakeNode.model ?? '',
      mode: awakeNode.mode,
      startupCommand: '',
      keepAwake: isNodeKeepAwake(awakeNode),
    })
    expect(renamePatch.keep_awake).toBe(true)
    expect(renamePatch.name).toBe('renamed-worker')
    expect(hasLaunchConfigChanges(awakeNode, renamePatch)).toBe(false)

    const asleepNode = makeNode({ keep_awake: 0 })
    const asleepPatch = buildNodeSettingsPatch({
      name: 'renamed-worker',
      emoji: '',
      presetId: asleepNode.preset_id,
      model: asleepNode.model ?? '',
      mode: asleepNode.mode,
      startupCommand: '',
      keepAwake: isNodeKeepAwake(asleepNode),
    })
    expect(asleepPatch.keep_awake).toBe(false)
    expect(hasLaunchConfigChanges(asleepNode, asleepPatch)).toBe(false)
  })

  it('toggles keep_awake independently of launch config restart prompts', () => {
    const node = makeNode({ keep_awake: 0 })
    const patch = buildNodeSettingsPatch({
      name: node.name,
      emoji: '',
      presetId: node.preset_id,
      model: node.model ?? '',
      mode: node.mode,
      startupCommand: '',
      keepAwake: true,
    })
    expect(patch.keep_awake).toBe(true)
    expect(hasLaunchConfigChanges(node, patch)).toBe(false)
  })
})

describe('session /model send guard and payload', () => {
  it('only enables in-session /model for supported idle nodes without pending interactions', () => {
    const claude = makeNode({ preset_id: 'claude' })
    const gemini = makeNode({ preset_id: 'gemini' })
    expect(supportsSessionModelSlashCommand(claude, claudePreset, presets)).toBe(true)
    expect(supportsSessionModelSlashCommand(gemini, geminiPreset, presets)).toBe(false)

    expect(resolveSessionModelSendGuard({ status: 'idle', supported: true })).toEqual({
      visible: true,
      enabled: true,
      reason: null,
    })
    expect(resolveSessionModelSendGuard({ status: 'running', supported: true })).toEqual({
      visible: true,
      enabled: false,
      reason: '请等待当前回合结束后再操作',
    })
    expect(
      resolveSessionModelSendGuard({
        status: 'idle',
        interaction: { kind: 'permission' },
        supported: true,
      }).enabled
    ).toBe(false)
    expect(resolveSessionModelSendGuard({ status: 'stopped', supported: true }).visible).toBe(false)
    expect(resolveSessionModelSendGuard({ status: 'idle', supported: false }).visible).toBe(false)
  })
})
