import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  detectStaticNodeModel,
  discoverNodeDefaultModel,
} from '../../src/kernel/model-discovery.ts'
import { extractTranscriptModel, startSessionCapture } from '../../src/kernel/session-capture.ts'
import {
  extractModelFromArgs,
  inferModeFromArgs,
  parseCliCommand,
  resolveNodeBrand,
  resolveNodeDisplayConfig,
} from '../../src/shared/node-config.ts'
import { inferPresetFromStartupCommand } from '../../src/shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../src/shared/types.ts'

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_CLI_HOME',
  'GEMINI_HOME',
  'QWEN_HOME',
  'KIMI_HOME',
  'KIMI_CODE_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'ANTIGRAVITY_HOME',
  'OPENAI_MODEL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'GEMINI_MODEL',
  'CODEX_MODEL',
  'KIMI_MODEL',
  'QWEN_MODEL',
  'OPENCODE_MODEL',
  'MODEL',
  'CUSTOM_MODELS',
  'AGENT_STUDIO_MODELS',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const

let tempHome = ''
let savedEnv: Record<string, string | undefined> = {}

const writeFile = (relativePath: string, content: string): string => {
  const full = join(tempHome, relativePath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
  return full
}

const makePreset = (id: string, options: Partial<CommandPreset> = {}): CommandPreset => ({
  id,
  base_preset_id: null,
  display_name: id,
  command: id,
  args: [],
  env: {},
  is_builtin: true,
  created_at: 0,
  updated_at: 0,
  ...options,
})

const makeNode = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: 'n-test',
  task_id: 't-test',
  parent_id: null,
  name: 'worker',
  role: 'worker',
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default',
  startup_command: null,
  cwd: tempHome,
  status: 'running',
  session_id: null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 0,
  updated_at: 0,
  ...overrides,
})

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'studio-node-config-'))
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.HOME = tempHome
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('CLI option parsing', () => {
  it('extracts --model / -m in both space and equals forms, plus Codex -c model=...', () => {
    expect(extractModelFromArgs(['--model', 'claude-sonnet-4-6'], 'claude')).toBe(
      'claude-sonnet-4-6'
    )
    expect(extractModelFromArgs(['--model=gpt-5.3-codex'], 'codex')).toBe('gpt-5.3-codex')
    expect(extractModelFromArgs(['-m', 'gemini-2.5-pro'], 'gemini')).toBe('gemini-2.5-pro')
    expect(extractModelFromArgs(['-m=qwen3-coder-plus'], 'qwen')).toBe('qwen3-coder-plus')
    expect(extractModelFromArgs(['--model', 'first', '--model', 'second'], 'claude')).toBe('second')
    expect(extractModelFromArgs(['-c', 'model="gpt-5.2-codex"'], 'codex')).toBe('gpt-5.2-codex')
    expect(extractModelFromArgs(['--config', 'model=o3'], 'codex')).toBe('o3')
    expect(extractModelFromArgs(['--model'], 'claude')).toBeNull()
  })

  it('maps permission flags across all seven supported CLIs', () => {
    expect(inferModeFromArgs(['--permission-mode', 'plan'], 'claude')).toBe('plan')
    expect(inferModeFromArgs(['--permission-mode=acceptEdits'], 'claude')).toBe('auto')
    expect(inferModeFromArgs(['--permission-mode', 'bypassPermissions'], 'claude')).toBe(
      'full-access'
    )
    expect(inferModeFromArgs(['--dangerously-skip-permissions'], 'claude')).toBe('full-access')

    expect(
      inferModeFromArgs(['--ask-for-approval', 'never', '--sandbox', 'workspace-write'], 'codex')
    ).toBe('auto')
    expect(inferModeFromArgs(['--sandbox=workspace-write', '-a', 'never'], 'codex')).toBe('auto')
    expect(inferModeFromArgs(['--dangerously-bypass-approvals-and-sandbox'], 'codex')).toBe(
      'full-access'
    )
    expect(inferModeFromArgs(['-s', 'danger-full-access'], 'codex')).toBe('full-access')
    expect(inferModeFromArgs(['--full-auto'], 'codex')).toBe('auto')

    expect(inferModeFromArgs(['--approval-mode', 'auto_edit'], 'gemini')).toBe('auto')
    expect(inferModeFromArgs(['--yolo'], 'gemini')).toBe('full-access')
    expect(inferModeFromArgs(['-y'], 'gemini')).toBe('full-access')

    expect(inferModeFromArgs(['--approval-mode=auto_edit'], 'qwen')).toBe('auto')
    expect(inferModeFromArgs(['--approval-mode', 'yolo'], 'qwen')).toBe('full-access')

    expect(inferModeFromArgs(['-y'], 'kimi')).toBe('auto')
    expect(inferModeFromArgs(['--auto'], 'kimi')).toBe('full-access')

    expect(inferModeFromArgs(['--mode', 'accept-edits'], 'agy')).toBe('accept-edits')
    expect(inferModeFromArgs(['--mode=auto'], 'agy')).toBe('auto')
    expect(inferModeFromArgs(['--mode', 'plan'], 'agy')).toBe('plan')
    expect(inferModeFromArgs(['--dangerously-skip-permissions'], 'agy')).toBe('full-access')

    expect(inferModeFromArgs(['--model', 'anthropic/claude-sonnet-4-6'], 'opencode')).toBeNull()
  })

  it('stops parsing at -- and shell separators, and unwraps env prefixes, shells, and runners', () => {
    const envWrapped = parseCliCommand(
      'env FOO=bar ANTHROPIC_MODEL="claude-haiku-4-5" claude --model "claude-opus-4-6" --permission-mode=plan --verbose',
      'claude'
    )
    expect(envWrapped.model).toBe('claude-opus-4-6')
    expect(envWrapped.mode).toBe('plan')
    expect(envWrapped.inlineEnv).toEqual({ FOO: 'bar', ANTHROPIC_MODEL: 'claude-haiku-4-5' })
    expect(envWrapped.args).toContain('--verbose')

    const shellWrapped = parseCliCommand(
      `bash -lc 'claude -m sonnet --dangerously-skip-permissions'`,
      'claude'
    )
    expect(shellWrapped.model).toBe('sonnet')
    expect(shellWrapped.mode).toBe('full-access')

    const runner = parseCliCommand('npx -y @anthropic-ai/claude-code --model haiku', 'claude')
    expect(runner.model).toBe('haiku')

    const afterDoubleDash = parseCliCommand('claude -- --model not-a-flag', 'claude')
    expect(afterDoubleDash.model).toBeNull()

    const chained = parseCliCommand('codex -m gpt-5.2-codex && codex -m other', 'codex')
    expect(chained.model).toBe('gpt-5.2-codex')
  })
})

describe('resolveNodeDisplayConfig', () => {
  it('renders identical structured config regardless of how the node was created', () => {
    const presets = [makePreset('claude', { display_name: 'Claude Code' })]
    const viaOptions = resolveNodeDisplayConfig(
      makeNode({
        model: 'claude-sonnet-4-6',
        mode: 'plan',
        session_id: '11111111-2222-3333-4444-555555555555',
      }),
      presets[0],
      presets
    )
    const viaCommand = resolveNodeDisplayConfig(
      makeNode({
        preset_id: 'claude',
        startup_command:
          'claude --model claude-sonnet-4-6 --permission-mode plan --session-id 11111111-2222-3333-4444-555555555555 --verbose --debug-api',
      }),
      presets[0],
      presets
    )

    expect(viaOptions.cliLabel).toBe('Claude Code')
    expect(viaCommand.cliLabel).toBe('Claude Code')
    expect(viaCommand.model).toBe(viaOptions.model)
    expect(viaCommand.mode).toBe(viaOptions.mode)
    expect(viaCommand.modeLabel).toBe(viaOptions.modeLabel)
    expect(viaCommand.sessionId).toBe(viaOptions.sessionId)
    expect(viaCommand.startupCommand).toContain('--verbose --debug-api')
  })

  it('honors session > command > explicit > config > fallback priority', () => {
    const presets = [makePreset('claude', { display_name: 'Claude Code' })]
    const base = makeNode({
      startup_command: 'claude --model from-command',
      detected_model: 'from-session',
      detected_model_source: 'session',
    })

    const session = resolveNodeDisplayConfig(
      { ...base, model: 'from-explicit' },
      presets[0],
      presets
    )
    expect([session.model, session.modelSource]).toEqual(['from-session', 'session'])

    const command = resolveNodeDisplayConfig(
      { ...base, model: 'from-explicit', detected_model: null, detected_model_source: null },
      presets[0],
      presets
    )
    expect([command.model, command.modelSource]).toEqual(['from-command', 'command'])

    const explicit = resolveNodeDisplayConfig(
      makeNode({ model: 'from-explicit' }),
      presets[0],
      presets
    )
    expect([explicit.model, explicit.modelSource]).toEqual(['from-explicit', 'explicit'])

    const config = resolveNodeDisplayConfig(
      makeNode({ detected_model: 'from-config', detected_model_source: 'config' }),
      presets[0],
      presets
    )
    expect([config.model, config.modelSource]).toEqual(['from-config', 'config'])

    const fallback = resolveNodeDisplayConfig(makeNode(), presets[0], presets)
    expect([fallback.model, fallback.modelSource]).toEqual([null, 'default'])
  })

  it('resolves custom aliases and wrapper commands, keeping unsupported args out of badges', () => {
    const alias = makePreset('team-claude', {
      base_preset_id: 'claude',
      display_name: 'Team Claude',
      command: 'custom-claude-wrapper',
      args: ['claude', '--model', 'claude-haiku-4-5'],
      env: { ANTHROPIC_MODEL: 'claude-sonnet-4-6' },
      is_builtin: false,
    })
    const raw =
      'custom-claude-wrapper claude --permission-mode acceptEdits --mcp-config /tmp/mcp.json'
    const node = makeNode({ preset_id: 'team-claude', startup_command: raw })
    const resolved = resolveNodeDisplayConfig(node, alias, [alias])

    expect(resolved.brand).toBe('claude')
    expect(resolved.cliLabel).toBe('Team Claude')
    expect(resolved.model).toBe('claude-haiku-4-5')
    expect(resolved.mode).toBe('auto')
    expect(resolved.modeLabel).toBe('Accept edits')
    expect(resolved.startupCommand).toBe(raw)
    expect(node.startup_command).toBe(raw)
  })

  it('prefers explicit non-default node.mode over command mode', () => {
    const node = makeNode({
      mode: 'full-access',
      startup_command: 'claude --permission-mode plan',
    })
    const resolved = resolveNodeDisplayConfig(node)
    expect(resolved.mode).toBe('full-access')
    expect(resolved.modeLabel).toBe('Bypass')
  })

  it('unwraps cmd /c and powershell -Command before inferring brand and permission mode', () => {
    const presets = [
      makePreset('claude', { display_name: 'Claude Code' }),
      makePreset('codex', { display_name: 'Codex' }),
    ]
    const cmdNode = makeNode({
      preset_id: 'claude',
      startup_command:
        'cmd /d /s /c ""D:\\_qa\\bin\\claude.cmd" --model claude-opus-4-6 --permission-mode plan"',
    })
    const cmdResolved = resolveNodeDisplayConfig(cmdNode, presets[0], presets)
    expect(cmdResolved.brand).toBe('claude')
    expect(cmdResolved.cliLabel).toBe('Claude Code')
    expect(cmdResolved.model).toBe('claude-opus-4-6')
    expect(cmdResolved.mode).toBe('plan')
    expect(cmdResolved.modeLabel).toBe('Plan')

    const psNode = makeNode({
      preset_id: 'codex',
      startup_command:
        'powershell -NoProfile -Command "& \'D:\\_qa\\wrappers\\path with spaces\\qa-wrapper.ps1\' -m gpt-5.3-codex --full-auto"',
    })
    const psResolved = resolveNodeDisplayConfig(psNode, presets[1], presets)
    expect(psResolved.brand).toBe('codex')
    expect(psResolved.cliLabel).toBe('Codex')
    expect(psResolved.model).toBe('gpt-5.3-codex')
    expect(psResolved.mode).toBe('auto')
    expect(psResolved.modeLabel).toBe('Workspace write')
  })

  it('keeps path-based custom aliases from hijacking bare built-in CLI commands', () => {
    const presets = [
      makePreset('claude', { display_name: 'Claude Code' }),
      makePreset('codex', { display_name: 'Codex' }),
      makePreset('opencode', { display_name: 'OpenCode' }),
      makePreset('claude-static', {
        base_preset_id: 'claude',
        display_name: 'claude-static',
        command: 'D:\\_qa\\bin\\claude.cmd',
        env: { ANTHROPIC_BASE_URL: 'https://example.invalid' },
        is_builtin: false,
      }),
      makePreset('codex-static', {
        base_preset_id: 'codex',
        display_name: 'codex-static',
        command: 'D:\\_qa\\bin\\codex.cmd',
        is_builtin: false,
      }),
      makePreset('opencode-static', {
        base_preset_id: 'opencode',
        display_name: 'opencode-static',
        command: 'D:\\_qa\\bin\\opencode.cmd',
        is_builtin: false,
      }),
      makePreset('bare-claude-cmd', {
        base_preset_id: 'claude',
        display_name: 'bare-claude-cmd',
        command: 'claude.cmd',
        is_builtin: false,
      }),
      makePreset('claude-alias', {
        base_preset_id: 'claude',
        display_name: 'claude-alias',
        command: 'D:\\_qa\\wrappers\\path with spaces\\qa-wrapper.cmd',
        is_builtin: false,
      }),
    ]

    const cases: Array<{
      presetId: string
      command: string
      label: string
      presetMatch: string | null
      model: string | null
      mode: string
      modeLabel: string
    }> = [
      {
        presetId: 'claude',
        command: 'claude --model claude-opus-4-6 --permission-mode plan',
        label: 'Claude Code',
        presetMatch: 'claude',
        model: 'claude-opus-4-6',
        mode: 'plan',
        modeLabel: 'Plan',
      },
      {
        presetId: 'claude',
        command: 'claude --model=claude-haiku-4-5 --permission-mode=acceptEdits',
        label: 'Claude Code',
        presetMatch: 'claude',
        model: 'claude-haiku-4-5',
        mode: 'auto',
        modeLabel: 'Accept edits',
      },
      {
        presetId: 'claude',
        command: 'claude -m claude-sonnet-4-6 --permission-mode bypassPermissions',
        label: 'Claude Code',
        presetMatch: 'claude',
        model: 'claude-sonnet-4-6',
        mode: 'full-access',
        modeLabel: 'Bypass',
      },
      {
        presetId: 'claude',
        command: 'claude -m=claude-sonnet-4-6 --dangerously-skip-permissions',
        label: 'Claude Code',
        presetMatch: 'claude',
        model: 'claude-sonnet-4-6',
        mode: 'full-access',
        modeLabel: 'Bypass',
      },
      {
        presetId: 'codex',
        command: 'codex -c model="gpt-5.2-codex" --full-auto',
        label: 'Codex',
        presetMatch: 'codex',
        model: 'gpt-5.2-codex',
        mode: 'auto',
        modeLabel: 'Workspace write',
      },
      {
        presetId: 'codex',
        command: 'codex -a never -s workspace-write --model gpt-5.3-codex',
        label: 'Codex',
        presetMatch: 'codex',
        model: 'gpt-5.3-codex',
        mode: 'auto',
        modeLabel: 'Workspace write',
      },
      {
        presetId: 'codex',
        command: 'codex --dangerously-bypass-approvals-and-sandbox -m gpt-5.3-codex',
        label: 'Codex',
        presetMatch: 'codex',
        model: 'gpt-5.3-codex',
        mode: 'full-access',
        modeLabel: 'Full access',
      },
      {
        presetId: 'opencode',
        command: 'opencode --model anthropic/claude-sonnet-4-6',
        label: 'OpenCode',
        presetMatch: 'opencode',
        model: 'anthropic/claude-sonnet-4-6',
        mode: 'default',
        modeLabel: 'Default',
      },
      {
        presetId: 'claude',
        command:
          'npx.cmd -y @anthropic-ai/claude-code --model claude-haiku-4-5 --permission-mode acceptEdits',
        label: 'Claude Code',
        presetMatch: 'claude',
        model: 'claude-haiku-4-5',
        mode: 'auto',
        modeLabel: 'Accept edits',
      },
      {
        presetId: 'claude-alias',
        command:
          '"D:\\_qa\\wrappers\\path with spaces\\qa-wrapper.cmd" --model "claude-opus-4-6" --permission-mode plan',
        label: 'claude-alias',
        presetMatch: 'claude-alias',
        model: 'claude-opus-4-6',
        mode: 'plan',
        modeLabel: 'Plan',
      },
      {
        presetId: 'claude-static',
        command: '"D:\\_qa\\bin\\claude.cmd" --model claude-haiku-4-5 --permission-mode plan',
        label: 'claude-static',
        presetMatch: 'claude-static',
        model: 'claude-haiku-4-5',
        mode: 'plan',
        modeLabel: 'Plan',
      },
    ]

    for (const c of cases) {
      const nodePreset = presets.find((p) => p.id === c.presetId)
      const node = makeNode({ preset_id: c.presetId, startup_command: c.command })
      const resolved = resolveNodeDisplayConfig(node, nodePreset, presets)
      expect([c.command, resolved.cliLabel]).toEqual([c.command, c.label])
      expect([c.command, resolved.model]).toEqual([c.command, c.model])
      expect([c.command, resolved.modeLabel]).toEqual([c.command, c.modeLabel])
      const inferred = inferPresetFromStartupCommand(presets, c.command)
      expect([c.command, inferred.preset?.id ?? null]).toEqual([c.command, c.presetMatch])
    }
  })

  it('keeps the node own preset for same-family commands, switches on another CLI or wrapper', () => {
    const teamClaude = makePreset('team-claude', {
      base_preset_id: 'claude',
      display_name: 'Team Claude',
      command: 'claude',
      args: [],
      is_builtin: false,
    })
    const flagAlias = makePreset('claude-plan', {
      base_preset_id: 'claude',
      display_name: 'Claude Plan',
      command: 'claude-alias',
      args: ['--foo'],
      is_builtin: false,
    })
    const claude = makePreset('claude', { display_name: 'Claude Code' })
    const codex = makePreset('codex', { display_name: 'Codex' })
    const builtinPresets = [flagAlias, claude, codex]
    const presets = [teamClaude, ...builtinPresets]

    expect(
      resolveNodeBrand(
        makeNode({ preset_id: 'team-claude', startup_command: 'claude --model claude-opus-4-6' }),
        teamClaude,
        presets
      ).preset?.id
    ).toBe('team-claude')
    expect(
      resolveNodeBrand(
        makeNode({ preset_id: 'claude', startup_command: 'claude-alias --foo --model sonnet' }),
        claude,
        presets
      ).preset?.id
    ).toBe('claude-plan')
    expect(
      inferPresetFromStartupCommand(presets, 'claude-alias --foo --model sonnet').preset?.id
    ).toBe('claude-plan')
    expect(
      resolveNodeDisplayConfig(
        makeNode({ preset_id: 'claude', startup_command: 'codex -m gpt-5.3-codex --full-auto' }),
        claude,
        builtinPresets
      )
    ).toMatchObject({ brand: 'codex', cliLabel: 'Codex', model: 'gpt-5.3-codex', mode: 'auto' })
    expect(
      resolveNodeDisplayConfig(
        makeNode({
          preset_id: 'claude',
          startup_command: 'bash -lc "claude --permission-mode plan"',
        }),
        claude,
        builtinPresets
      )
    ).toMatchObject({ brand: 'claude', cliLabel: 'Claude Code', mode: 'plan' })
  })
})

describe('static default model discovery', () => {
  it('reads Claude settings, wrapper-isolated homes, and env overrides in precedence order', () => {
    writeFile('.claude/settings.json', JSON.stringify({ model: 'claude-config-default' }))
    writeFile(
      '.custom-claude-wrapper/harnesses/claude/home/.claude/settings.json',
      JSON.stringify({ model: 'claude-wrapper-default' })
    )

    const claudeNode = makeNode({ preset_id: 'claude' })
    expect(discoverNodeDefaultModel({ node: claudeNode })).toBe('claude-config-default')

    const wrapperNode = makeNode({
      preset_id: 'custom',
      startup_command: 'custom-claude-wrapper claude',
    })
    expect(discoverNodeDefaultModel({ node: wrapperNode })).toBe('claude-wrapper-default')

    const alias = makePreset('team-claude', {
      base_preset_id: 'claude',
      command: 'custom-claude-wrapper',
      env: { ANTHROPIC_MODEL: 'claude-alias-env' },
      is_builtin: false,
    })
    expect(
      discoverNodeDefaultModel({
        node: makeNode({ preset_id: 'team-claude' }),
        preset: alias,
        presets: [alias],
      })
    ).toBe('claude-alias-env')

    expect(
      discoverNodeDefaultModel({
        node: makeNode({
          preset_id: 'team-claude',
          startup_command: 'ANTHROPIC_MODEL=claude-inline-env custom-claude-wrapper claude',
        }),
        preset: alias,
        presets: [alias],
      })
    ).toBe('claude-inline-env')
  })

  it('reads Codex config.toml including --profile overrides', () => {
    writeFile(
      '.codex/config.toml',
      ['model = "gpt-5.2-codex"', '', '[profiles.review]', 'model = "gpt-5.3-codex"'].join('\n')
    )
    expect(discoverNodeDefaultModel({ node: makeNode({ preset_id: 'codex' }) })).toBe(
      'gpt-5.2-codex'
    )
    expect(
      discoverNodeDefaultModel({
        node: makeNode({ preset_id: 'codex', startup_command: 'codex --profile review' }),
      })
    ).toBe('gpt-5.3-codex')
  })

  it('returns null rather than guessing when no default model is configured', () => {
    process.env.MODEL = 'unrelated-shell-model'
    expect(discoverNodeDefaultModel({ node: makeNode({ preset_id: 'claude' }) })).toBeNull()
    expect(discoverNodeDefaultModel({ node: makeNode({ preset_id: 'codex' }) })).toBeNull()
  })
})

describe('session transcript model extraction', () => {
  it('extracts the latest main-session Claude model, skipping sidechains and partial lines', () => {
    const lines = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [] },
      }),
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        message: { role: 'assistant', model: 'claude-haiku-4-5', content: [] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', model: 'claude-opus-4-6', content: [] },
      }),
      '{"type":"assistant","message":{"model":"truncated',
    ]
    const file = writeFile('claude-session.jsonl', `${lines.join('\n')}\n`)
    expect(extractTranscriptModel(file, 'claude')).toBe('claude-opus-4-6')
  })

  it('scans the tail of large Claude transcripts', () => {
    const padding = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x'.repeat(180000) } })}\n`
    const reply = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [] } })}\n`
    const file = writeFile('claude-large.jsonl', padding + reply)
    expect(extractTranscriptModel(file, 'claude')).toBe('claude-sonnet-4-6')
  })

  it('prefers the latest Codex turn_context model and falls back to session_meta', () => {
    const file = writeFile(
      'codex-rollout.jsonl',
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'abc', model: 'gpt-5.1-codex' } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }),
        '',
      ].join('\n')
    )
    expect(extractTranscriptModel(file, 'codex')).toBe('gpt-5.3-codex')

    const metaOnly = writeFile(
      'codex-meta-only.jsonl',
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'abc', model: 'gpt-5.2-codex' } })}\n`
    )
    expect(extractTranscriptModel(metaOnly, 'codex')).toBe('gpt-5.2-codex')
  })

  it('extracts models from Gemini/Qwen JSON and JSONL chat transcripts', () => {
    const geminiJson = writeFile(
      'gemini-chat.json',
      JSON.stringify({
        sessionId: '11111111-2222-3333-4444-555555555555',
        messages: [
          { type: 'user', content: 'hi' },
          { type: 'gemini', model: 'gemini-2.5-pro', content: 'hello' },
        ],
      })
    )
    expect(extractTranscriptModel(geminiJson, 'gemini')).toBe('gemini-2.5-pro')

    const qwenJsonl = writeFile(
      'qwen-chat.jsonl',
      `${JSON.stringify({ type: 'assistant', model: 'qwen3-coder-plus', content: 'hi' })}\n`
    )
    expect(extractTranscriptModel(qwenJsonl, 'qwen')).toBe('qwen3-coder-plus')
  })

  it('reports model changes through startSessionCapture.flushNow without timers', async () => {
    const sessionsDir = join(tempHome, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const transcript = join(sessionsDir, `${sessionId}.jsonl`)

    const captured: string[] = []
    const models: string[] = []
    const abort = new AbortController()
    const handle = startSessionCapture({
      spec: { kind: 'glob-newest', pattern: join(sessionsDir, '*.jsonl') },
      brand: 'claude',
      cwd: tempHome,
      startedAt: Date.now() - 1000,
      getOutput: () => '',
      signal: abort.signal,
      onCapture: (id) => captured.push(id),
      onModelDetected: (model) => models.push(model),
    })

    writeFileSync(
      transcript,
      `${JSON.stringify({ cwd: tempHome, type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [] } })}\n`,
      'utf8'
    )
    handle.flushNow()
    handle.flushNow()
    expect(captured).toEqual([sessionId])
    expect(models).toEqual(['claude-sonnet-4-6'])

    appendFileSync(
      transcript,
      `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-6', content: [] } })}\n`,
      'utf8'
    )
    utimesSync(transcript, new Date(), new Date(Date.now() + 2000))
    handle.flushNow()
    expect(models).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6'])

    abort.abort()
    handle.stop()
    await handle.done
  })
})

describe('SQLite detected_model persistence', () => {
  it('persists detected_model and detected_model_source on nodes', () => {
    writeFile('.claude/settings.json', JSON.stringify({ model: 'claude-sonnet-4-6' }))
    const db = new StudioDb(':memory:')
    try {
      const now = Date.now()
      const project = db.createProject({ name: 'demo', root_dir: tempHome })
      const root = makeNode({ id: 'n-root', task_id: 't-1', role: 'leader', name: 'boss' })
      const detected = detectStaticNodeModel(db, root)
      db.insertTaskWithRoot(
        {
          id: 't-1',
          project_id: project.id,
          name: 'task',
          root_node_id: root.id,
          created_at: now,
          updated_at: now,
        },
        {
          ...root,
          detected_model: detected,
          detected_model_source: detected ? 'config' : null,
        },
        'token-secret'
      )
      const stored = db.getNode('n-root')
      expect(stored?.detected_model).toBe('claude-sonnet-4-6')
      expect(stored?.detected_model_source).toBe('config')

      db.updateNode('n-root', {
        detected_model: 'claude-opus-4-6',
        detected_model_source: 'session',
      })
      const updated = db.getNode('n-root')
      expect(updated?.detected_model).toBe('claude-opus-4-6')
      expect(updated?.detected_model_source).toBe('session')
    } finally {
      db.close()
    }
  })
})
