import { describe, expect, it } from 'vitest'
import {
  formatModelIdLabel,
  resolveModelBadgeSummary,
  resolveModelPickerRowState,
} from '../../src/renderer/src/node-settings-form.ts'
import type { AgentNode, CommandPreset, DiscoveredModel } from '../../src/shared/types.ts'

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

const presets = [claudePreset]

const discovered: DiscoveredModel[] = [
  { id: 'sonnet', label: 'Sonnet', source: 'builtin' },
  { id: 'opus', label: 'Opus', source: 'builtin' },
  { id: 'haiku', label: 'Haiku', source: 'builtin' },
]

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

const resolveRows = (node: AgentNode, models: DiscoveredModel[] = discovered) => {
  const summary = resolveModelBadgeSummary(node, claudePreset, presets)
  const known = models.some((m) => m.id === summary.startupDefault)
  const ids = [
    '',
    ...(summary.startupDefault && !known ? [summary.startupDefault] : []),
    ...models.map((m) => m.id),
  ]
  const rows = Object.fromEntries(
    ids.map((id) => [
      id,
      resolveModelPickerRowState(id, summary.sessionModel, summary.startupDefault),
    ])
  )
  return { summary, rows }
}

describe('model picker session vs startup default selection', () => {
  it('checks the session model row and pins the diverging startup default row', () => {
    const { summary, rows } = resolveRows(
      makeNode({
        model: 'sonnet',
        detected_model: 'opus',
        detected_model_source: 'session',
      })
    )
    expect(summary.sessionModel).toBe('opus')
    expect(summary.startupDefault).toBe('sonnet')

    expect(rows.opus).toEqual({
      isSession: true,
      isStartupDefault: false,
      showStartupPin: false,
    })
    expect(rows.sonnet).toEqual({
      isSession: false,
      isStartupDefault: true,
      showStartupPin: true,
    })
    expect(rows['']).toEqual({
      isSession: false,
      isStartupDefault: false,
      showStartupPin: false,
    })
    expect(rows.haiku).toEqual({
      isSession: false,
      isStartupDefault: false,
      showStartupPin: false,
    })
  })

  it('shows a single check without a startup pin when session and startup default match', () => {
    const { rows } = resolveRows(
      makeNode({
        model: 'sonnet',
        detected_model: 'sonnet',
        detected_model_source: 'session',
      })
    )
    expect(rows.sonnet).toEqual({
      isSession: true,
      isStartupDefault: true,
      showStartupPin: false,
    })
    expect(Object.values(rows).filter((r) => r.isSession)).toHaveLength(1)
    expect(Object.values(rows).filter((r) => r.showStartupPin)).toHaveLength(0)
  })

  it('falls back to checking the startup default row when the session has not reported a model', () => {
    const explicit = resolveRows(
      makeNode({ model: 'sonnet', detected_model: 'opus', detected_model_source: 'config' })
    )
    expect(explicit.summary.sessionModel).toBeNull()
    expect(explicit.rows.sonnet).toEqual({
      isSession: true,
      isStartupDefault: true,
      showStartupPin: false,
    })
    expect(explicit.rows.opus?.showStartupPin).toBe(false)

    const cliDefault = resolveRows(makeNode({ model: null }))
    expect(cliDefault.rows['']).toEqual({
      isSession: true,
      isStartupDefault: true,
      showStartupPin: false,
    })
    expect(Object.values(cliDefault.rows).filter((r) => r.isSession)).toHaveLength(1)
    expect(Object.values(cliDefault.rows).filter((r) => r.showStartupPin)).toHaveLength(0)
  })

  it('keeps an unlisted session model in the header and pins the startup default without crashing', () => {
    const { summary, rows } = resolveRows(
      makeNode({
        model: 'sonnet',
        detected_model: 'unlisted-session-model',
        detected_model_source: 'session',
      })
    )
    expect(summary.sessionModel ?? summary.display.model ?? '待会话上报').toBe(
      'unlisted-session-model'
    )
    expect(rows['unlisted-session-model']).toBeUndefined()
    expect(Object.values(rows).filter((r) => r.isSession)).toHaveLength(0)
    expect(rows.sonnet).toEqual({
      isSession: false,
      isStartupDefault: true,
      showStartupPin: true,
    })
  })

  it('checks the session model and pins the CLI default row when startup follows CLI default', () => {
    const { summary, rows } = resolveRows(
      makeNode({
        model: null,
        detected_model: 'opus',
        detected_model_source: 'session',
      })
    )
    expect(summary.startupLabel).toBe('CLI 默认')
    expect(rows.opus).toEqual({
      isSession: true,
      isStartupDefault: false,
      showStartupPin: false,
    })
    expect(rows['']).toEqual({
      isSession: false,
      isStartupDefault: true,
      showStartupPin: true,
    })
  })

  it('aligns the startup pin with --model from a custom startup command', () => {
    const { summary, rows } = resolveRows(
      makeNode({
        model: null,
        startup_command: 'claude --model custom-opus',
        detected_model: 'sonnet',
        detected_model_source: 'session',
      })
    )
    expect(summary.startupLabel).toBe('custom-opus')
    expect(rows.sonnet?.isSession).toBe(true)
    expect(rows['custom-opus']).toEqual({
      isSession: false,
      isStartupDefault: true,
      showStartupPin: true,
    })
    expect(rows['']?.showStartupPin).toBe(false)
  })
})

describe('formatModelIdLabel', () => {
  it('keeps short and boundary-length model IDs intact', () => {
    expect(formatModelIdLabel('sonnet')).toBe('sonnet')
    expect(formatModelIdLabel('example-vendor-model-20261124')).toBe(
      'example-vendor-model-20261124'
    )
    const exact = 'a'.repeat(30)
    expect(formatModelIdLabel(exact)).toBe(exact)
  })

  it('middle-truncates long IDs so shared prefixes stay distinguishable by tail', () => {
    const nov = formatModelIdLabel('example-vendor-model-20261124-fast')
    const decEarly = formatModelIdLabel('example-vendor-model-20261208-fast')
    const decLate = formatModelIdLabel('example-vendor-model-20261215-preview')

    for (const label of [nov, decEarly, decLate]) {
      expect([...label]).toHaveLength(30)
      expect(label).toContain('…')
      expect(label.startsWith('example-')).toBe(true)
    }
    expect(nov).toMatch(/20261124-fast$/)
    expect(decEarly).toMatch(/20261208-fast$/)
    expect(decLate).toMatch(/20261215-preview$/)
    expect(new Set([nov, decEarly, decLate]).size).toBe(3)
  })

  it('honors custom maxLength and leaves degenerate inputs untouched', () => {
    const compact = formatModelIdLabel('example-vendor-model-20261215-preview', 20)
    expect([...compact]).toHaveLength(20)
    expect(compact.endsWith('5-preview')).toBe(true)

    const tiny = 'abcdef'
    expect(formatModelIdLabel(tiny, 2)).toBe(tiny)
    expect(formatModelIdLabel('')).toBe('')
  })

  it('counts unicode code points instead of UTF-16 code units', () => {
    const emojis = '🚀'.repeat(20)
    expect(formatModelIdLabel(emojis)).toBe(emojis)
    const long = `🚀model-${'x'.repeat(20)}-v2-preview-🚀`
    const formatted = formatModelIdLabel(long)
    expect([...formatted]).toHaveLength(30)
    expect(formatted.startsWith('🚀')).toBe(true)
    expect(formatted.endsWith('-🚀')).toBe(true)
  })
})
