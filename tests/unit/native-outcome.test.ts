import { describe, expect, it } from 'vitest'
import { classifyNativeOutcome } from '../../src/kernel/native-outcome.ts'
import type { NodeInteractionState } from '../../src/shared/types.ts'

const picker = {
  id: 'i-1',
  task_id: 't-1',
  node_id: 'n-1',
  kind: 'menu',
  label: 'Select a model',
  excerpt: '',
  detected_at: 1,
  updated_at: 1,
  notified_parent_at: null,
  escalated_to_user: false,
  escalation_note: null,
} as unknown as NodeInteractionState

describe('classifyNativeOutcome', () => {
  it('reports applied only on the explicit confirmation for that command', () => {
    expect(
      classifyNativeOutcome('claude', '/model', ['❯ /model opus', 'Set model to opus'], null)
    ).toEqual({ status: 'applied', reason: 'Set model to opus', side_effects: [] })
    expect(
      classifyNativeOutcome('claude', '/effort', ['Set effort level to max is session-only'], null)
    ).toMatchObject({ status: 'applied', side_effects: [] })
    // Another command's confirmation is not evidence for this one.
    expect(classifyNativeOutcome('claude', '/effort', ['Set model to opus'], null)).toMatchObject({
      status: 'sent',
      reason: null,
    })
    expect(classifyNativeOutcome('claude', '/fast', ['Fast mode ON'], null).status).toBe('sent')
  })

  it('surfaces a saved user default only when the CLI says so', () => {
    expect(
      classifyNativeOutcome(
        'claude',
        '/effort',
        ['Set effort level to max (saved as your default for new sessions)'],
        null
      )
    ).toEqual({
      status: 'applied',
      reason: 'Set effort level to max (saved as your default for new sessions)',
      side_effects: ['Saved as the default for new Claude Code sessions.'],
    })
    expect(
      classifyNativeOutcome(
        'claude',
        '/model',
        ["Set model to opus, but couldn't save it as your default: ANTHROPIC_MODEL is set"],
        null
      ).side_effects
    ).toEqual([])
  })

  it.each([
    ['claude', '/frobnicate', 'Unknown command: /frobnicate'],
    ['claude', '/effort', 'Invalid effort level: turbo'],
    [
      'claude',
      '/effort',
      'Not applied: CLAUDE_CODE_EFFORT_LEVEL=low overrides effort this session',
    ],
    ['claude', '/model', 'Model switch to opus was blocked by a PreModelSwitch hook'],
    ['codex', '/frobnicate', `Unrecognized command '/frobnicate'. Type "/" for a list.`],
    ['codex', '/model', "Model 'gpt-x' is unavailable. Use /model to see available models."],
    ['codex', '/model', "Unexpected argument '--fast'. Use '--reasoning=<level>'."],
    ['codex', '/model', "'/model' is disabled while a task is in progress."],
    ['kimi', '/model', 'Unknown model alias: turbo'],
    ['kimi', '/model', 'No models configured. Run /login to set one up.'],
  ])('rejects %s %s on explicit error text', (brand, command, line) => {
    expect(classifyNativeOutcome(brand, command, ['❯ ', line], null)).toEqual({
      status: 'rejected',
      reason: line,
      side_effects: [],
    })
  })

  it('reports a detected picker or dialog as awaiting input, never as applied', () => {
    expect(classifyNativeOutcome('kimi', '/model', ['Choose a model'], picker)).toEqual({
      status: 'awaiting_input',
      reason: 'Select a model',
      side_effects: [],
    })
    expect(classifyNativeOutcome('claude', '/model', ['Set model to opus'], picker).status).toBe(
      'awaiting_input'
    )
    // An explicit refusal still wins; the interaction itself travels with the result.
    expect(
      classifyNativeOutcome('codex', '/x', ["Unrecognized command '/x'."], picker).status
    ).toBe('rejected')
  })

  it('recognizes the Kimi model picker footer before the detector classifies it', () => {
    expect(
      classifyNativeOutcome(
        'kimi',
        '/model',
        ['k2-turbo   thinking ◀ high ▶', 'Enter to save · Alt+S session only'],
        null
      )
    ).toMatchObject({ status: 'awaiting_input', reason: 'picker' })
    expect(classifyNativeOutcome('kimi', '/swarm', ['Alt+S'], null).status).toBe('sent')
  })

  // QA F2: the input analyzer reports these as a local menu and raises no interaction.
  it.each([
    [
      'plain',
      [
        'Select Model and Effort',
        '› 1. gpt-6.2-sol (current)   Balanced',
        '  2. gpt-6.3-astra           Deepest',
        'Press enter to confirm or esc to cancel',
      ],
    ],
    [
      'boxed',
      [
        '╭──────────────────────────────────╮',
        '│ Select Model and Effort          │',
        '│ ❯ 1. gpt-6.2-sol                 │',
        '│   2. gpt-6.3-astra               │',
        '╰──────────────────────────────────╯',
      ],
    ],
    ['footer only', ['  Press enter to confirm or esc to cancel']],
    ['cancel hint', ['❯ 1. low', '  2. high', 'esc to cancel']],
  ])('reports a %s picker screen as awaiting input without an interaction', (_kind, lines) => {
    for (const brand of ['codex', 'claude', 'kimi']) {
      expect(classifyNativeOutcome(brand, '/model', lines, null)).toEqual({
        status: 'awaiting_input',
        reason: 'picker',
        side_effects: [],
      })
    }
  })

  it('does not mistake ordinary numbered output for a picker', () => {
    expect(
      classifyNativeOutcome('codex', '/status', ['1. model: gpt-6.2-sol', '2. effort: high'], null)
    ).toMatchObject({ status: 'sent' })
    expect(
      classifyNativeOutcome('codex', '/status', ['› 1. a numbered reply line', 'more text'], null)
    ).toMatchObject({ status: 'sent' })
  })

  it('never borrows another CLI wording and reports plain delivery as sent', () => {
    // Kimi turns unknown commands into prompts, so a model reply may contain any text.
    expect(classifyNativeOutcome('kimi', '/x', ['Unknown command: /x'], null).status).toBe('sent')
    expect(classifyNativeOutcome('gemini', '/model', ['Set model to x'], null).status).toBe('sent')
    expect(classifyNativeOutcome('claude', '/model', [], null)).toEqual({
      status: 'sent',
      reason: null,
      side_effects: [],
    })
  })
})
