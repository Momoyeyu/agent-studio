import { describe, expect, it, vi } from 'vitest'
import {
  extractCommandModel,
  resolveModelMismatchWarning,
} from '../../src/renderer/src/model-warning.ts'
import { describeSessionIssue } from '../../src/renderer/src/session-issue.ts'
import { isNodeLiveStatus } from '../../src/renderer/src/store-events.ts'
import {
  formatNodeStatusLabel,
  isNodeDormant,
  isNodeWakeable,
  resolveNodeDotStatus,
  resolveNodePresence,
  summarizeTaskAttention,
} from '../../src/renderer/src/workspace-badges.ts'
import type { AgentNode, DiscoveredModel } from '../../src/shared/types.ts'

vi.mock('../../src/renderer/src/api.ts', () => ({
  api: { listModels: vi.fn(async () => ({ models: [], default_model: null })) },
}))

const model = (id: string): DiscoveredModel => ({ id, source: 'builtin' })

const node = (overrides: Partial<AgentNode> = {}): AgentNode =>
  ({
    id: 'n1',
    task_id: 't1',
    status: 'stopped',
    exit_code: null,
    ...overrides,
  }) as AgentNode

describe('0.7.9 node logical presence vs physical PTY residency', () => {
  it('keeps isNodeLiveStatus strictly physical so terminal attach never mistakes dormancy for a live PTY', () => {
    expect(isNodeLiveStatus(node({ status: 'idle' }))).toBe(true)
    expect(isNodeLiveStatus(node({ status: 'running' }))).toBe(true)
    expect(isNodeLiveStatus(node({ status: 'starting' }))).toBe(true)
    expect(isNodeLiveStatus(node({ status: 'stopped', user_stopped: 0 }))).toBe(false)
    expect(isNodeLiveStatus(node({ status: 'exited', exit_code: 0, user_stopped: 0 }))).toBe(false)
    expect(isNodeLiveStatus(undefined)).toBe(false)
  })

  it('treats dormant non-resident nodes without user_stopped=1 as online with a normal green idle dot', () => {
    for (const dormant of [
      node({ status: 'stopped', user_stopped: 0 }),
      node({ status: 'stopped' }),
      node({ status: 'exited', exit_code: 0, user_stopped: 0 }),
      node({ status: 'exited', exit_code: 143 }),
    ]) {
      expect(resolveNodePresence(dormant)).toBe('online')
      expect(resolveNodeDotStatus(dormant)).toBe('idle')
      expect(formatNodeStatusLabel(dormant)).toBe('空闲（休眠，发消息即唤醒）')
      expect(isNodeDormant(dormant)).toBe(true)
      expect(isNodeWakeable(dormant)).toBe(true)
    }
  })

  it('keeps resident idle indistinguishable in dot color from dormant online', () => {
    const resident = node({ status: 'idle', user_stopped: 0 })
    expect(resolveNodePresence(resident)).toBe('online')
    expect(resolveNodeDotStatus(resident)).toBe('idle')
    expect(resolveNodeDotStatus(resident)).toBe(
      resolveNodeDotStatus(node({ status: 'stopped', user_stopped: 0 }))
    )
    expect(formatNodeStatusLabel(resident)).toBe('空闲')
    expect(isNodeDormant(resident)).toBe(false)
  })

  it('marks only explicit user_stopped=1 as offline gray while still wakeable by human input', () => {
    for (const status of ['stopped', 'exited'] as const) {
      const stopped = node({ status, exit_code: 0, user_stopped: 1 })
      expect(resolveNodePresence(stopped)).toBe('offline')
      expect(resolveNodeDotStatus(stopped)).toBe('stopped')
      expect(formatNodeStatusLabel(stopped)).toBe('已停止')
      expect(isNodeDormant(stopped)).toBe(false)
      expect(isNodeWakeable(stopped)).toBe(true)
    }
  })

  it('surfaces starting, running, session_issue faults and abnormal exits as distinct states', () => {
    expect(resolveNodeDotStatus(node({ status: 'starting', user_stopped: 0 }))).toBe('starting')
    expect(isNodeWakeable(node({ status: 'starting' }))).toBe(false)
    expect(resolveNodeDotStatus(node({ status: 'running' }))).toBe('running')
    expect(formatNodeStatusLabel(node({ status: 'running' }))).toBe('运行中')

    const spawnFault = node({ status: 'stopped', session_issue: 'spawn_fault' })
    expect(resolveNodePresence(spawnFault)).toBe('fault')
    expect(resolveNodeDotStatus(spawnFault)).toBe('exited')
    expect(formatNodeStatusLabel(spawnFault)).toBe('启动失败')
    expect(isNodeWakeable(spawnFault)).toBe(false)
    expect(isNodeDormant(spawnFault)).toBe(false)

    expect(formatNodeStatusLabel(node({ session_issue: 'owner_conflict' }))).toBe('会话归属冲突')
    expect(formatNodeStatusLabel(node({ session_issue: 'missing_transcript' }))).toBe(
      '会话转录缺失'
    )

    const crashed = node({ status: 'exited', exit_code: 1, user_stopped: 0 })
    expect(resolveNodePresence(crashed)).toBe('fault')
    expect(resolveNodeDotStatus(crashed)).toBe('exited')
    expect(formatNodeStatusLabel(crashed)).toBe('异常退出（退出码 1）')
  })

  it('counts dormant online nodes as idle (not offline) and spawn_fault as exited in task summaries', () => {
    const summary = summarizeTaskAttention(
      [
        node({ id: 'd1', status: 'stopped', user_stopped: 0 }),
        node({ id: 'd2', status: 'exited', exit_code: 0 }),
        node({ id: 'off', status: 'stopped', user_stopped: 1 }),
        node({ id: 'fault', status: 'stopped', session_issue: 'spawn_fault' }),
      ],
      {},
      0
    )
    expect(summary.idle).toBe(2)
    expect(summary.offline).toBe(1)
    expect(summary.exited).toBe(1)
    expect(summary.running).toBe(0)
  })
})

describe('non-blocking model mismatch warning', () => {
  const available = [model('claude-sonnet-4-5'), model('gpt-5')]

  it('warns only when a non-empty discovery list lacks the configured model', () => {
    const warning = resolveModelMismatchWarning('missing-model', available)
    expect(warning).toContain('missing-model')
    expect(warning).toContain('不在可用列表中')
  })

  it('returns null when the model is present, the list is empty, or CLI default (blank) is used', () => {
    expect(resolveModelMismatchWarning('claude-sonnet-4-5', available)).toBeNull()
    expect(resolveModelMismatchWarning('  gpt-5  ', available)).toBeNull()
    expect(resolveModelMismatchWarning('missing-model', [])).toBeNull()
    expect(resolveModelMismatchWarning('', available)).toBeNull()
    expect(resolveModelMismatchWarning('   ', available)).toBeNull()
    expect(resolveModelMismatchWarning(null, available)).toBeNull()
    expect(resolveModelMismatchWarning(undefined, available)).toBeNull()
  })

  it('extracts --model / -m / codex -c model=... from alias and startup commands', () => {
    expect(extractCommandModel('claude --model sonnet', 'claude')).toBe('sonnet')
    expect(extractCommandModel('claude -m "claude-opus-4"', 'claude')).toBe('claude-opus-4')
    expect(extractCommandModel('codex -c model=gpt-5', 'codex')).toBe('gpt-5')
    expect(extractCommandModel('codex -c \'model="gpt-5.1"\'', 'codex')).toBe('gpt-5.1')
    expect(extractCommandModel('FOO=1 claude --model=haiku', 'claude')).toBe('haiku')
    expect(extractCommandModel('npx -y @openai/codex -c model=o3', 'codex')).toBe('o3')
    expect(extractCommandModel('claude --dangerously-skip-permissions', 'claude')).toBeNull()
    expect(extractCommandModel('', 'claude')).toBeNull()
  })
})

describe('session issue presentation including spawn_fault', () => {
  it('surfaces spawn_fault detail with danger tone and retry-start action', () => {
    const info = describeSessionIssue(
      'spawn_fault',
      '  404 model_not_found: foo  ',
      'sess-12345678'
    )
    expect(info).toMatchObject({
      badgeLabel: '启动失败',
      bannerTitle: '启动失败',
      description: '404 model_not_found: foo',
      tone: 'danger',
      canFreshStart: true,
      primaryAction: 'retry',
      primaryLabel: '重试启动',
    })
  })

  it('falls back to a concise hint when spawn_fault has no detail and hides fresh-start without a session', () => {
    const info = describeSessionIssue('spawn_fault', '   ', null)
    expect(info?.tone).toBe('danger')
    expect(info?.description).toBe('进程启动失败，请检查启动命令与模型配置')
    expect(info?.canFreshStart).toBe(false)
  })

  it('preserves owner_conflict and missing_transcript warning presentation', () => {
    const conflict = describeSessionIssue('owner_conflict', null, '12345678-abcd')
    expect(conflict?.badgeLabel).toBe('归属冲突')
    expect(conflict?.tone).toBe('warning')
    expect(conflict?.canFreshStart).toBe(true)
    expect(conflict?.primaryAction).toBe('release_conflict')
    expect(conflict?.primaryLabel).toBe('解除占用并恢复')

    const missing = describeSessionIssue('missing_transcript', null, '12345678-abcd')
    expect(missing?.badgeLabel).toBe('转录缺失')
    expect(missing?.tone).toBe('warning')
    expect(missing?.primaryAction).toBe('retry')
    expect(missing?.primaryLabel).toBe('重试恢复')
    expect(describeSessionIssue(null, null, null)).toBeNull()
  })
})
