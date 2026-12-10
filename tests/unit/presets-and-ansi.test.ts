import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  sliceSafeUtf8Tail,
  stripTerminalQueries,
  summarizeTerminalTail,
  trimRingBuffer,
} from '../../src/kernel/ansi.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  buildNodeLaunch,
  createShellLaunch,
  inferPresetFromStartupCommand,
  resolvePreset,
} from '../../src/kernel/presets.ts'
import { getAgentStudioSkillStatus, installAgentStudioSkill } from '../../src/kernel/skill.ts'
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

describe('first-class session_id launch composition', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555'

  it.each([
    { presetId: 'claude', resumeFlag: '--resume', modeArgs: ['--permission-mode', 'acceptEdits'] },
    {
      presetId: 'codex',
      resumeFlag: 'resume',
      modeArgs: ['--ask-for-approval', 'never', '--sandbox', 'workspace-write'],
    },
    { presetId: 'gemini', resumeFlag: '--resume', modeArgs: ['--approval-mode', 'auto_edit'] },
    { presetId: 'kimi', resumeFlag: '--session', modeArgs: ['-y'] },
    { presetId: 'agy', resumeFlag: '--conversation', modeArgs: ['--mode', 'auto'] },
    { presetId: 'opencode', resumeFlag: '--session', modeArgs: [] },
    { presetId: 'qwen', resumeFlag: '--resume', modeArgs: ['--approval-mode', 'auto_edit'] },
  ])('composes mode, model and $resumeFlag <session-id> for $presetId', ({
    presetId,
    resumeFlag,
    modeArgs,
  }) => {
    const db = new StudioDb(':memory:')
    try {
      expect(PUBLIC_CLI_CAPABILITIES[presetId]?.resume_args?.(sessionId)).toEqual([
        resumeFlag,
        sessionId,
      ])
      const launch = buildNodeLaunch(db, {
        preset_id: presetId,
        mode: 'auto',
        model: 'test-model',
        session_id: sessionId,
      })
      expect(launch.command).toBe(presetId)
      expect(launch.args).toEqual([...modeArgs, '--model', 'test-model', resumeFlag, sessionId])
    } finally {
      db.close()
    }
  })

  it('inherits resume_args through aliases and skips appending when resume is disabled', () => {
    const db = new StudioDb(':memory:')
    try {
      db.upsertPreset({
        id: 'team-claude',
        base_preset_id: 'claude',
        display_name: 'Team Claude',
        command: 'wrapper-claude',
        args: ['--effort', 'high'],
      })

      const aliasPreset = resolvePreset(db, 'team-claude').preset
      const rootCaps = PUBLIC_CLI_CAPABILITIES[aliasPreset.base_preset_id ?? aliasPreset.id]
      expect(rootCaps?.resume_args?.('<session-id>')).toEqual(['--resume', '<session-id>'])

      const launch = buildNodeLaunch(db, {
        preset_id: 'team-claude',
        mode: 'default',
        model: null,
        session_id: sessionId,
      })
      expect(launch.command).toBe('wrapper-claude')
      expect(launch.args).toEqual(['--effort', 'high', '--resume', sessionId])

      const fresh = buildNodeLaunch(
        db,
        { preset_id: 'team-claude', mode: 'default', model: null, session_id: sessionId },
        { resume: false }
      )
      expect(fresh.args).toEqual(['--effort', 'high'])
    } finally {
      db.close()
    }
  })
})

describe('custom startup command & session import', () => {
  it('wraps startup commands in login interactive shell on POSIX and cmd.exe on Windows', () => {
    const zsh = createShellLaunch('claude --resume abc-123', { SHELL: '/bin/zsh' }, 'darwin')
    expect(zsh).toEqual({ command: '/bin/zsh', args: ['-lic', 'claude --resume abc-123'] })

    const fish = createShellLaunch(
      'codex resume xyz',
      { SHELL: '/opt/homebrew/bin/fish' },
      'darwin'
    )
    expect(fish).toEqual({ command: '/opt/homebrew/bin/fish', args: ['-ic', 'codex resume xyz'] })

    const win = createShellLaunch(
      'claude --resume abc',
      { ComSpec: 'C:\\Windows\\cmd.exe' },
      'win32'
    )
    expect(win).toEqual({
      command: 'C:\\Windows\\cmd.exe',
      args: ['/d', '/s', '/c', 'claude --resume abc'],
    })
  })

  it('infers CLI brand and capabilities from startup_command without double-appending flags', () => {
    const db = new StudioDb(':memory:')
    try {
      db.upsertPreset({
        id: 'my-codex',
        base_preset_id: 'codex',
        display_name: 'My Codex',
        command: 'wrapper',
        args: ['codex'],
        env: { CUSTOM_FLAG: '1' },
      })

      const presets = db.listPresets()
      expect(inferPresetFromStartupCommand(presets, 'claude --resume s-1').brand).toBe('claude')
      expect(
        inferPresetFromStartupCommand(presets, 'env FOO=bar agy --conversation=713b').brand
      ).toBe('agy')
      expect(inferPresetFromStartupCommand(presets, 'kimi -r session_42').brand).toBe('kimi')
      expect(inferPresetFromStartupCommand(presets, 'wrapper codex resume 999').preset?.id).toBe(
        'my-codex'
      )

      const launch = buildNodeLaunch(db, {
        preset_id: 'my-codex',
        mode: 'full-access',
        model: 'ignored-when-custom',
        session_id: 'should-not-append',
        startup_command: 'wrapper codex resume 01a222c7',
      })
      expect(launch.args.at(-1)).toBe('wrapper codex resume 01a222c7')
      expect(launch.brand).toBe('codex')
      expect(launch.capabilities?.brand).toBe('codex')
      expect(launch.env).toEqual({ CUSTOM_FLAG: '1' })

      const customShell = buildNodeLaunch(db, {
        preset_id: 'custom',
        mode: 'default',
        model: null,
        session_id: null,
        startup_command: 'python3 my-agent.py --interactive',
      })
      expect(customShell.args.at(-1)).toBe('python3 my-agent.py --interactive')
      expect(customShell.brand).toBe('python3')
      expect(customShell.capabilities).toBeNull()
    } finally {
      db.close()
    }
  })
})

describe('global skill status & installation', () => {
  it('detects missing global skill, installs all targets, and detects drift', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'agent-studio-skill-test-'))
    try {
      const before = getAgentStudioSkillStatus(fakeHome)
      expect(before.installed).toBe(false)
      expect(before.up_to_date).toBe(false)
      expect(before.missing_paths.length).toBeGreaterThanOrEqual(5)

      const res = installAgentStudioSkill(fakeHome)
      expect(res.installed.length).toBe(before.targets.length)

      const after = getAgentStudioSkillStatus(fakeHome)
      expect(after.installed).toBe(true)
      expect(after.up_to_date).toBe(true)
      expect(after.missing_paths).toEqual([])

      writeFileSync(
        join(fakeHome, '.agents', 'skills', 'agent-studio', 'SKILL.md'),
        'stale',
        'utf8'
      )
      const drifted = getAgentStudioSkillStatus(fakeHome)
      expect(drifted.installed).toBe(true)
      expect(drifted.up_to_date).toBe(false)
    } finally {
      rmSync(fakeHome, { recursive: true, force: true })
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

  it('slices truncated UTF-8 + ANSI tails cleanly without U+FFFD or orphan escape fragments', () => {
    // Construct a buffer sliced right inside a 3-byte CJK char ("中") and a CSI color sequence.
    const full = Buffer.from('prefix中文\u001b[38;2;215;119;87mheader\r\n干净的第二行\r\n', 'utf8')
    const midCjk = full.subarray(7) // starts on UTF-8 continuation byte of '中'
    const safe1 = sliceSafeUtf8Tail(midCjk, true)
    expect(safe1).not.toContain('\ufffd')
    expect(safe1).toBe('干净的第二行\r\n')

    // Truncated stream with NO newlines starting mid-CSI sequence (e.g., cursor-positioned TUI)
    const midCsi = Buffer.from('38;2;215;119;87m\u001b[1;1HClaude Code 中文', 'utf8')
    const safe2 = sliceSafeUtf8Tail(midCsi, true)
    expect(safe2).toBe('\u001b[1;1HClaude Code 中文')

    // Plain text without newlines or orphan escapes must not be chopped
    const plain = Buffer.from('Hello 中文', 'utf8')
    expect(sliceSafeUtf8Tail(plain, true)).toBe('Hello 中文')
    expect(sliceSafeUtf8Tail(plain, false)).toBe('Hello 中文')
  })

  it('strips terminal interrogation queries while preserving normal ANSI styling', () => {
    const raw =
      '\u001b[38;2;215;119;87mTitle\u001b[0m\u001b[6n\u001b[c\u001b[>0c\u001b]11;?\u0007\u001b[?2026$p\u001b[?uOK'
    expect(stripTerminalQueries(raw)).toBe('\u001b[38;2;215;119;87mTitle\u001b[0mOK')
  })

  it('trims ring buffers at clean boundaries without splitting surrogate pairs or ANSI sequences', () => {
    const emoji = '🚀' // UTF-16 surrogate pair
    const raw = `line0\n${emoji}\u001b[38;2;1;2;3mline1\nline2\n`
    const trimmed = trimRingBuffer(raw, raw.length - 7)
    expect(trimmed.startsWith('\ud800')).toBe(false)
    expect(trimmed).toContain('line2')
    expect(trimmed).not.toMatch(/^[0-9;]+m/)
  })
})
