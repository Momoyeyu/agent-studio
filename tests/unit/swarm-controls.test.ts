import { describe, expect, it } from 'vitest'
import {
  resolveSwarmBadge,
  resolveSwarmSessionGuard,
} from '../../src/renderer/src/node-settings-form.ts'
import type { AgentNode, CommandPreset, NodeStatus } from '../../src/shared/types.ts'

const CJK = /[\u4e00-\u9fff]/
const SWARM_VALUES = [true, false, null, undefined] as const
const BUSY_REASON = '请等待当前回合结束后再操作'
const HIDDEN_SEND = { visible: false, enabled: false, reason: null }

const kimiPreset: CommandPreset = {
  id: 'kimi',
  base_preset_id: null,
  display_name: 'Kimi Code',
  command: 'kimi',
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
}

const kimiWorkPreset: CommandPreset = {
  ...kimiPreset,
  id: 'kimi-work',
  base_preset_id: 'kimi',
  display_name: 'Kimi Work',
  is_builtin: false,
}

const claudePreset: CommandPreset = {
  ...kimiPreset,
  id: 'claude',
  display_name: 'Claude Code',
  command: 'claude',
}

const geminiPreset: CommandPreset = {
  ...kimiPreset,
  id: 'gemini',
  display_name: 'Gemini',
  command: 'gemini',
}

const presets = [kimiPreset, kimiWorkPreset, claudePreset, geminiPreset]

const makeNode = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: 'n-1',
  task_id: 't-1',
  parent_id: null,
  name: 'worker',
  role: 'worker',
  emoji: null,
  preset_id: 'kimi',
  model: null,
  detected_model: null,
  detected_model_source: null,
  mode: 'default',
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

type GuardInput = Parameters<typeof resolveSwarmSessionGuard>[0]

const guardInput = (overrides: Partial<GuardInput> = {}): GuardInput => ({
  brand: 'kimi',
  swarmChanged: true,
  target: true,
  hasSession: true,
  brandChanged: false,
  usingCustomCommand: false,
  status: 'idle',
  interaction: null,
  ...overrides,
})

describe('resolveSwarmBadge', () => {
  const swarmCapable: Array<[string, CommandPreset]> = [
    ['kimi built-in', kimiPreset],
    ['kimi-work alias', kimiWorkPreset],
  ]

  it.each(swarmCapable)('shows on/off pills for %s and hides null/undefined', (_name, preset) => {
    const onBadge = resolveSwarmBadge(makeNode({ preset_id: preset.id, swarm: true }), preset)
    const offBadge = resolveSwarmBadge(makeNode({ preset_id: preset.id, swarm: false }), preset)
    expect(onBadge).toMatchObject({ enabled: true, label: 'Swarm' })
    expect(offBadge).toMatchObject({ enabled: false, label: 'Swarm 关' })
    expect(onBadge?.tooltip).toContain('开启')
    expect(offBadge?.tooltip).toContain('关闭')
    for (const swarm of [null, undefined]) {
      const node = makeNode({ preset_id: preset.id, swarm })
      expect(resolveSwarmBadge(node, preset, presets), String(swarm)).toBeNull()
    }
  })

  it('resolves the alias from the preset list and the built-in without preset arguments', () => {
    const aliasNode = makeNode({ preset_id: 'kimi-work', swarm: true })
    expect(resolveSwarmBadge(aliasNode, undefined, presets)).toMatchObject({
      enabled: true,
      label: 'Swarm',
    })
    const builtinNode = makeNode({ preset_id: 'kimi', swarm: false })
    expect(resolveSwarmBadge(builtinNode)).toMatchObject({ enabled: false, label: 'Swarm 关' })
  })

  it('follows multi-level alias chains like the kernel launch-env resolution', () => {
    const teamKimi: CommandPreset = {
      ...kimiWorkPreset,
      id: 'team-kimi',
      base_preset_id: 'kimi-work',
    }
    const node = makeNode({ preset_id: 'team-kimi', swarm: true })
    expect(resolveSwarmBadge(node, teamKimi, [...presets, teamKimi])?.enabled).toBe(true)
  })

  const nonSwarm: Array<[string, CommandPreset]> = [
    ['claude', claudePreset],
    ['gemini', geminiPreset],
  ]

  it.each(nonSwarm)('returns null for non-swarm %s at every swarm value', (id, preset) => {
    for (const swarm of SWARM_VALUES) {
      const node = makeNode({ preset_id: preset.id, swarm })
      expect(resolveSwarmBadge(node, preset, presets), `${id}:${String(swarm)}`).toBeNull()
    }
  })

  it('returns null whenever a custom startup command owns launch flags', () => {
    for (const [, preset] of swarmCapable) {
      for (const swarm of SWARM_VALUES) {
        const node = makeNode({
          preset_id: preset.id,
          swarm,
          startup_command: 'kimi --yolo',
        })
        const label = `${preset.id}:${String(swarm)}`
        expect(resolveSwarmBadge(node, preset, presets), label).toBeNull()
      }
    }
    const blank = makeNode({ preset_id: 'kimi', swarm: true, startup_command: '   ' })
    expect(resolveSwarmBadge(blank, kimiPreset, presets)?.enabled).toBe(true)
  })

  it('explains first-message activation before a session and new-sessions-only after one', () => {
    const badges = (sessionId: string | null) =>
      [true, false].map((swarm) =>
        resolveSwarmBadge(makeNode({ swarm, session_id: sessionId }), kimiPreset, presets)
      )
    const fresh = badges(null)
    const resumed = badges('sess-1')
    for (const badge of [...fresh, ...resumed]) expect(badge?.tooltip).toMatch(CJK)
    for (const badge of fresh) {
      expect(badge?.tooltip).toContain('首次发送消息创建会话时生效')
      expect(badge?.tooltip).not.toContain('重启')
    }
    for (const [index, badge] of resumed.entries()) {
      expect(badge?.tooltip).toContain('仅对新会话生效')
      expect(badge?.tooltip).toContain('重启会接续当前会话')
      expect(badge?.tooltip).not.toBe(fresh[index]?.tooltip)
    }
  })
})

describe('resolveSwarmSessionGuard', () => {
  const suppressed: Array<[string, Partial<GuardInput>]> = [
    ['swarmChanged: false', { swarmChanged: false }],
    ['hasSession: false', { hasSession: false }],
    ['brandChanged: true', { brandChanged: true }],
    ['usingCustomCommand: true', { usingCustomCommand: true }],
  ]

  it.each(suppressed)('shows no notice or command when %s', (_label, overrides) => {
    expect(resolveSwarmSessionGuard(guardInput(overrides))).toEqual({
      showNotice: false,
      command: null,
      send: HIDDEN_SEND,
    })
  })

  it('offers explicit /swarm on or /swarm off for Kimi and none when resetting to default', () => {
    expect(resolveSwarmSessionGuard(guardInput({ target: true }))).toEqual({
      showNotice: true,
      command: '/swarm on',
      send: { visible: true, enabled: true, reason: null },
    })
    expect(resolveSwarmSessionGuard(guardInput({ target: false }))).toEqual({
      showNotice: true,
      command: '/swarm off',
      send: { visible: true, enabled: true, reason: null },
    })
    expect(resolveSwarmSessionGuard(guardInput({ target: null }))).toEqual({
      showNotice: true,
      command: null,
      send: HIDDEN_SEND,
    })
  })

  it('keeps the restart notice for a non-swarm brand without offering a command', () => {
    expect(resolveSwarmSessionGuard(guardInput({ brand: 'claude' }))).toEqual({
      showNotice: true,
      command: null,
      send: HIDDEN_SEND,
    })
  })

  it('enables send only while idle with no pending interaction', () => {
    expect(resolveSwarmSessionGuard(guardInput({ status: 'idle' })).send).toEqual({
      visible: true,
      enabled: true,
      reason: null,
    })
    expect(resolveSwarmSessionGuard(guardInput({ status: 'running' })).send).toEqual({
      visible: true,
      enabled: false,
      reason: BUSY_REASON,
    })
    const pending = resolveSwarmSessionGuard(
      guardInput({ status: 'idle', interaction: { kind: 'permission' } })
    )
    expect(pending.send).toEqual({ visible: true, enabled: false, reason: BUSY_REASON })
  })

  const offlineStatuses: NodeStatus[] = ['starting', 'stopped', 'exited']

  it.each(offlineStatuses)('keeps notice and command but hides send while %s', (status) => {
    expect(resolveSwarmSessionGuard(guardInput({ status }))).toEqual({
      showNotice: true,
      command: '/swarm on',
      send: HIDDEN_SEND,
    })
  })
})
