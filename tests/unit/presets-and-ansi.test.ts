import { describe, expect, it } from 'vitest'
import { summarizeTerminalTail } from '../../src/kernel/ansi.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { buildNodeLaunch, resolvePreset } from '../../src/kernel/presets.ts'
import {
  DEFAULT_PERMISSION_MODES,
  PUBLIC_CLI_CAPABILITIES,
  permissionModesForPreset,
  preferredPermissionMode,
  splitCommandLine,
} from '../../src/shared/presets.ts'
import type { PermissionMode } from '../../src/shared/types.ts'

describe('splitCommandLine', () => {
  it('splits commands with spaces, quotes and escapes', () => {
    expect(splitCommandLine('wrapper codex --flag "hello world"')).toEqual([
      'wrapper',
      'codex',
      '--flag',
      'hello world',
    ])
    expect(splitCommandLine(`mycodex 'a b' c\\ d`)).toEqual(['mycodex', 'a b', 'c d'])
  })
})

describe('preset & alias resolution', () => {
  it('resolves aliases by id, display name, or full launch command and inherits base capabilities', () => {
    const db = new StudioDb(':memory:')
    try {
      db.upsertPreset({
        id: 'wrapper-agy',
        base_preset_id: 'agy',
        display_name: 'Wrapper Agy',
        command: 'wrapper',
        args: ['agy'],
      })

      expect(resolvePreset(db, 'wrapper-agy').preset.id).toBe('wrapper-agy')
      expect(resolvePreset(db, 'wrapper agy').preset.id).toBe('wrapper-agy')
      expect(resolvePreset(db, 'Wrapper Agy').capabilities?.brand).toBe('agy')

      const autoLaunch = buildNodeLaunch(db, {
        preset_id: 'wrapper-agy',
        mode: 'auto',
        model: 'custom-model',
        session_id: null,
      })
      expect(autoLaunch.command).toBe('wrapper')
      expect(autoLaunch.args).toEqual(['agy', '--mode', 'auto', '--model', 'custom-model'])

      const resumed = buildNodeLaunch(db, {
        preset_id: 'wrapper agy',
        mode: 'full-access',
        model: null,
        session_id: '11111111-2222-4333-8444-555555555555',
      })
      expect(resumed.args).toEqual([
        'agy',
        '--dangerously-skip-permissions',
        '--conversation',
        '11111111-2222-4333-8444-555555555555',
      ])
    } finally {
      db.close()
    }
  })

  it('uses per-brand permission flags for codex and kimi', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(
        buildNodeLaunch(db, { preset_id: 'codex', mode: 'auto', model: null, session_id: null })
          .args
      ).toEqual(['--ask-for-approval', 'never', '--sandbox', 'workspace-write'])
      expect(
        buildNodeLaunch(db, { preset_id: 'kimi', mode: 'auto', model: null, session_id: null }).args
      ).toEqual(['-y'])
      expect(
        buildNodeLaunch(db, {
          preset_id: 'kimi',
          mode: 'full-access',
          model: null,
          session_id: null,
        }).args
      ).toEqual(['--auto'])
    } finally {
      db.close()
    }
  })
})

describe('per-CLI permission_modes launch resolution', () => {
  const launchArgs = (db: StudioDb, presetId: string, mode: PermissionMode): string[] =>
    buildNodeLaunch(db, { preset_id: presetId, mode, model: null, session_id: null }).args

  it('resolves claude default, acceptEdits, plan and bypass modes', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(launchArgs(db, 'claude', 'default')).toEqual([])
      expect(launchArgs(db, 'claude', 'auto')).toEqual(['--permission-mode', 'acceptEdits'])
      expect(launchArgs(db, 'claude', 'plan')).toEqual(['--permission-mode', 'plan'])
      expect(launchArgs(db, 'claude', 'full-access')).toEqual(['--dangerously-skip-permissions'])
      expect(PUBLIC_CLI_CAPABILITIES.claude?.permission_modes.map((m) => m.id)).toEqual([
        'default',
        'auto',
        'plan',
        'full-access',
      ])
    } finally {
      db.close()
    }
  })

  it('resolves agy accept-edits, auto, plan and bypass modes', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(launchArgs(db, 'agy', 'default')).toEqual([])
      expect(launchArgs(db, 'agy', 'accept-edits')).toEqual(['--mode', 'accept-edits'])
      expect(launchArgs(db, 'agy', 'auto')).toEqual(['--mode', 'auto'])
      expect(launchArgs(db, 'agy', 'plan')).toEqual(['--mode', 'plan'])
      expect(launchArgs(db, 'agy', 'full-access')).toEqual(['--dangerously-skip-permissions'])
    } finally {
      db.close()
    }
  })

  it('resolves codex workspace-write and full-access modes', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(launchArgs(db, 'codex', 'default')).toEqual([])
      expect(launchArgs(db, 'codex', 'auto')).toEqual([
        '--ask-for-approval',
        'never',
        '--sandbox',
        'workspace-write',
      ])
      expect(launchArgs(db, 'codex', 'full-access')).toEqual([
        '--dangerously-bypass-approvals-and-sandbox',
      ])
      expect(launchArgs(db, 'codex', 'plan')).toEqual([])
    } finally {
      db.close()
    }
  })

  it('resolves gemini, qwen and opencode modes', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(launchArgs(db, 'gemini', 'auto')).toEqual(['--approval-mode', 'auto_edit'])
      expect(launchArgs(db, 'gemini', 'full-access')).toEqual(['--yolo'])
      expect(launchArgs(db, 'qwen', 'auto')).toEqual(['--approval-mode', 'auto_edit'])
      expect(launchArgs(db, 'qwen', 'full-access')).toEqual(['--approval-mode', 'yolo'])
      expect(launchArgs(db, 'opencode', 'default')).toEqual([])
      expect(launchArgs(db, 'opencode', 'auto')).toEqual([])
      expect(launchArgs(db, 'opencode', 'full-access')).toEqual([])
      expect(PUBLIC_CLI_CAPABILITIES.opencode?.permission_modes).toEqual([
        { id: 'default', label: 'Default', args: [] },
      ])
    } finally {
      db.close()
    }
  })

  it('inherits claude permission modes through aliases and handles pure custom commands', () => {
    const db = new StudioDb(':memory:')
    try {
      db.upsertPreset({
        id: 'wrapped-claude',
        base_preset_id: 'claude',
        display_name: 'Wrapped Claude',
        command: 'env-wrapper',
        args: ['claude'],
      })
      db.upsertPreset({
        id: 'plain-shell',
        display_name: 'Plain Shell',
        command: 'bash',
        args: ['-l'],
      })

      expect(launchArgs(db, 'wrapped-claude', 'plan')).toEqual([
        'claude',
        '--permission-mode',
        'plan',
      ])
      const wrapped = resolvePreset(db, 'wrapped-claude').preset
      expect(permissionModesForPreset(wrapped).map((m) => m.id)).toEqual([
        'default',
        'auto',
        'plan',
        'full-access',
      ])
      expect(preferredPermissionMode(permissionModesForPreset(wrapped)).id).toBe('auto')

      const custom = resolvePreset(db, 'plain-shell')
      expect(custom.capabilities).toBeNull()
      expect(launchArgs(db, 'plain-shell', 'full-access')).toEqual(['-l'])
      expect(launchArgs(db, 'plain-shell', 'plan')).toEqual(['-l'])
      expect(permissionModesForPreset(custom.preset)).toEqual(DEFAULT_PERMISSION_MODES)
      expect(preferredPermissionMode(permissionModesForPreset(custom.preset)).id).toBe('default')
    } finally {
      db.close()
    }
  })
})

describe('terminal peek rendering', () => {
  it('strips ANSI colors, collapses carriage-return spinners and bounds output', () => {
    const raw = '\u001b[31mloading 10%\rloading 90%\r\u001b[32mdone!\u001b[0m\r\nnext line\r\n'
    const text = summarizeTerminalTail(raw)
    expect(text).toBe('done!\nnext line')
    const capped = summarizeTerminalTail('a\nb\nc\nd', { lines: 2 })
    expect(capped).toBe('c\nd')
  })
})
