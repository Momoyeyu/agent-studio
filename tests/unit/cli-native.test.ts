import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs, readStdinExact } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import type { NativeCatalog, NativeCommandResult } from '../../src/shared/native-controls.ts'
import type { AgentNode, HandoffNodeResult } from '../../src/shared/types.ts'

const rpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/client.ts', () => ({ rpc: rpcMock }))

const exitMock = vi.fn()

const runCli = async (argv: string[]) => {
  const args = parseArgs(argv)
  const handler = COMMANDS[args.command]
  if (!handler) throw new Error(`Unknown command "${args.command}"`)
  const json = args.flags.json === true
  await handler({
    ...args,
    out: (data, human) => {
      if (json) console.log(JSON.stringify(data, null, 2))
      else human()
    },
    exit: exitMock,
  })
}

const loggedLines = () => vi.mocked(console.log).mock.calls.map((call) => String(call[0]))

const withStdin = (text: string) =>
  vi
    .spyOn(process, 'stdin', 'get')
    .mockReturnValue(Readable.from([text]) as unknown as typeof process.stdin)

const result = (overrides: Partial<NativeCommandResult> = {}): NativeCommandResult => ({
  node_id: 'n-worker',
  command: '/model',
  status: 'sent',
  reason: null,
  evidence: [],
  interaction: null,
  side_effects: [],
  ...overrides,
})

const node = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: 'n-worker',
  task_id: 't-1',
  parent_id: 'n-lead',
  name: 'worker',
  role: 'worker',
  emoji: null,
  preset_id: 'claude',
  model: 'opus',
  mode: 'default',
  startup_command: null,
  cwd: '/workspace',
  status: 'running',
  session_id: null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 1,
  updated_at: 1,
  ...overrides,
})

beforeEach(() => {
  rpcMock.mockReset()
  exitMock.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('studio command: raw native line', () => {
  it('ends Studio parsing at the first "/" token and keeps flag-like tails verbatim', () => {
    const parsed = parseArgs([
      'command',
      '--allow-persistent',
      '@w',
      '/model',
      'gpt-5.5',
      '--reasoning=xhigh',
      '-m',
      'x',
      '--help',
    ])
    expect(parsed.flags).toEqual({ 'allow-persistent': true })
    expect(parsed.positional).toEqual([
      '@w',
      '/model',
      'gpt-5.5',
      '--reasoning=xhigh',
      '-m',
      'x',
      '--help',
    ])
    // Other commands keep their normal flag parsing.
    expect(parseArgs(['send', '@w', '/model', '--json']).flags).toEqual({ json: true })
  })

  it.each([
    [
      ['command', '@w', '/model', 'gpt-5.5', '--reasoning=xhigh'],
      '/model gpt-5.5 --reasoning=xhigh',
    ],
    [['command', '@w', '--', '/effort', 'max'], '/effort max'],
    [['command', '@w', '/model  opus'], '/model  opus'],
    [['command', '--json', '@w', '/swarm', 'on'], '/swarm on'],
  ])('sends %j as one line', async (argv, line) => {
    rpcMock.mockResolvedValueOnce(result())
    await runCli(argv)
    expect(rpcMock).toHaveBeenCalledWith('node.nativeCommand', { target: '@w', line })
  })

  it('forwards --allow-persistent only when given', async () => {
    rpcMock.mockResolvedValue(result())
    await runCli(['command', '--allow-persistent', '@w', '/effort', 'max'])
    await runCli(['command', '@w', '/effort', 'max'])
    expect(rpcMock.mock.calls.map((call) => call[1])).toEqual([
      { target: '@w', line: '/effort max', allow_persistent: true },
      { target: '@w', line: '/effort max' },
    ])
  })

  it.each([
    [['command', '@w', '--reasoning=xhigh', '/model', 'x'], /Unknown option --reasoning/],
    [['command', '-m', 'x', '@w', '/model'], /Unknown option --model/],
    [['command', '/model', 'x'], /Missing <target>/],
    [['command', '@w'], /must start with "\/"/],
    [['command', '@w', 'oops', '/model'], /must start with "\/"/],
    [['command'], /Usage: studio command/],
  ])('rejects %j before calling the kernel', async (argv, message) => {
    await expect(runCli(argv)).rejects.toThrow(message)
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('reads exact stdin text with one trailing newline removed', async () => {
    withStdin('/model gpt-5.5 --reasoning=max\r\n')
    expect(await readStdinExact()).toBe('/model gpt-5.5 --reasoning=max')
    withStdin('  /x keeps  spaces\n\n')
    expect(await readStdinExact()).toBe('  /x keeps  spaces\n')

    withStdin('/model gpt-5.5 --reasoning=max\n')
    rpcMock.mockResolvedValueOnce(result())
    await runCli(['command', '@w', '--stdin'])
    expect(rpcMock).toHaveBeenCalledWith('node.nativeCommand', {
      target: '@w',
      line: '/model gpt-5.5 --reasoning=max',
    })
    await expect(runCli(['command', '@w', '--stdin', '/model'])).rejects.toThrow(/not both/)
  })
})

describe('studio command: results and exit codes', () => {
  it.each([
    ['sent', 0],
    ['applied', 0],
    ['awaiting_input', 3],
    ['blocked', 2],
    ['rejected', 2],
  ] as const)('maps %s to exit code %i', async (status, code) => {
    rpcMock.mockResolvedValueOnce(result({ status }))
    await runCli(['command', '@w', '/model', 'x'])
    expect(exitMock).toHaveBeenCalledWith(code)
  })

  it('lets request errors propagate (exit 1) without a status exit code', async () => {
    rpcMock.mockRejectedValueOnce(new Error('Permission denied'))
    await expect(runCli(['command', '@w', '/model', 'x'])).rejects.toThrow('Permission denied')
    expect(exitMock).not.toHaveBeenCalled()
  })

  it('states the persistent effect and the explicit next step when unacknowledged', async () => {
    rpcMock.mockResolvedValueOnce(
      result({
        status: 'blocked',
        reason: 'persistence_unacknowledged',
        evidence: ['This command may save a user default; confirm with allow_persistent.'],
        side_effects: ['May save the model as the default for new Claude Code sessions.'],
      })
    )
    await runCli(['command', '@w', '/model', 'opus'])
    expect(loggedLines()).toEqual([
      'blocked /model on @w: persistence_unacknowledged',
      '  | This command may save a user default; confirm with allow_persistent.',
      'Side effects: May save the model as the default for new Claude Code sessions.',
      'Next: Re-run with --allow-persistent to accept that effect, or relaunch with `studio switch @w --model <model> --effort <level>` for a durable launch change that leaves CLI defaults untouched.',
    ])
  })

  it('points pickers to an explicit studio respond and never claims a choice', async () => {
    rpcMock.mockResolvedValueOnce(
      result({
        status: 'awaiting_input',
        evidence: ['Select model', '> gpt-5.5', '  other-model'],
        interaction: {
          kind: 'menu',
          label: 'Select model',
          escalated_to_user: false,
          escalation_note: null,
          detected_at: 1,
        } as unknown as NativeCommandResult['interaction'],
      })
    )
    await runCli(['command', '@w', '/model'])
    const text = loggedLines().join('\n')
    expect(text).toContain('awaiting_input /model on @w')
    expect(text).toContain('  | > gpt-5.5')
    expect(text).toContain('[Waiting for input: Select model]')
    expect(text).toContain('studio respond @w; nothing was selected for you.')
  })

  it('prints applied evidence and side effects, and JSON unchanged', async () => {
    const applied = result({
      status: 'applied',
      command: '/effort',
      evidence: ['Set effort level to max (saved as your default for new sessions)'],
      side_effects: ['May save the effort as the default for new Claude Code sessions.'],
    })
    rpcMock.mockResolvedValueOnce(applied).mockResolvedValueOnce(applied)
    await runCli(['command', '--allow-persistent', '@w', '/effort', 'max'])
    expect(loggedLines()).toEqual([
      'applied /effort on @w',
      '  | Set effort level to max (saved as your default for new sessions)',
      'Side effects: May save the effort as the default for new Claude Code sessions.',
    ])
    vi.mocked(console.log).mockClear()
    await runCli(['command', '--json', '--allow-persistent', '@w', '/effort', 'max'])
    expect(JSON.parse(loggedLines().join('\n'))).toEqual(applied)
  })

  it.each([
    ['unverified_command', 'studio commands @w --observe'],
    ['busy', 'studio status @w'],
    ['dialog_pending', 'studio respond @w'],
    ['not_running', 'studio start @w'],
  ])('suggests the next step for %s', async (reason, hint) => {
    rpcMock.mockResolvedValueOnce(result({ status: 'blocked', reason, evidence: ['why'] }))
    await runCli(['command', '@w', '/model', 'x'])
    expect(loggedLines().at(-1)).toContain(hint)
  })

  it('never attributes output from a replaced process', async () => {
    rpcMock.mockResolvedValueOnce(result({ status: 'sent', reason: 'process_replaced' }))
    await runCli(['command', '@w', '/model', 'x'])
    expect(loggedLines()).toEqual([
      'sent /model on @w: process_replaced',
      'Next: The CLI process was replaced right after the command was typed, so no output is attributed to it; check studio peek @w.',
    ])
    expect(exitMock).toHaveBeenCalledWith(0)
  })
})

const catalog = (overrides: Partial<NativeCatalog> = {}): NativeCatalog => ({
  node_id: 'n-worker',
  brand: 'codex',
  launch_state: { model: 'gpt-5.5', effort: 'high', swarm: null },
  launch: {
    model: { syntax: '--model <model>', values: null, source: 'capability' },
    effort: {
      syntax: '--config model_reasoning_effort=<level>',
      values: ['low', 'medium', 'high', 'xhigh'],
      source: 'help',
    },
    swarm: null,
  },
  commands: [
    {
      name: '/model',
      argument_hint: '[model] [--reasoning=<level>] [--speed=<tier>]',
      description: 'Switch the model and reasoning effort in one line.',
      origin: 'capability',
      persistence: null,
    },
    {
      name: '/fast',
      argument_hint: null,
      description: 'Toggle the fast service tier.',
      origin: 'capability',
      persistence: 'Saves the fast tier in the Codex configuration.',
    },
    {
      name: '/review',
      argument_hint: null,
      description: null,
      origin: 'observed',
      persistence: null,
    },
  ],
  models: null,
  unknown_command: 'rejected',
  unavailable: [{ what: 'live command list', reason: 'Not observed yet.' }],
  observed_at: 1,
  ...overrides,
})

describe('studio commands', () => {
  it('reads the catalog with optional refresh and observation', async () => {
    rpcMock.mockResolvedValue(catalog())
    await runCli(['commands', '@w'])
    await runCli(['commands', '@w', '--refresh', '--observe'])
    expect(rpcMock.mock.calls).toEqual([
      ['node.nativeCommands', { target: '@w' }],
      ['node.nativeCommands', { target: '@w', refresh: true, observe: true }],
    ])
    await expect(runCli(['commands'])).rejects.toThrow(/Usage: studio commands/)
  })

  it('prints launch state, launch syntax with values and source, origins and gaps', async () => {
    rpcMock.mockResolvedValueOnce(catalog())
    await runCli(['commands', '@w'])
    expect(loggedLines()).toEqual([
      'Native controls of @w (n-worker) · codex',
      'Launch settings now: model=gpt-5.5 effort=high swarm=default',
      'Launch options (session-only; studio recruit / switch / handoff):',
      '  model  studio --model <model> -> --model <model> · values: not listed (capability)',
      '  effort studio --effort <level> -> --config model_reasoning_effort=<level> · values: low, medium, high, xhigh (help)',
      '  swarm  not available for this CLI',
      'Commands (studio command @w /<name> [args]):',
      '  /model [model] [--reasoning=<level>] [--speed=<tier>] - Switch the model and reasoning effort in one line. [capability]',
      '  /fast - Toggle the fast service tier. [capability]',
      '      may persist: Saves the fast tier in the Codex configuration. Requires --allow-persistent.',
      '  /review [observed]',
      'Unknown slash commands: the CLI rejects them.',
      'Unavailable:',
      '  - live command list: Not observed yet.',
    ])
  })

  it('explains prompt-style CLIs and swarm launch, and keeps JSON unchanged', async () => {
    const kimi = catalog({
      brand: 'kimi',
      launch_state: { model: null, effort: null, swarm: true },
      launch: {
        model: { syntax: '-m <model>', values: null, source: 'capability' },
        effort: null,
        swarm: {
          syntax: 'launch environment KIMI_CODE_SWARM=1 (on) / KIMI_CODE_SWARM=0 (off)',
          values: ['on', 'off'],
          source: 'capability',
        },
      },
      commands: [],
      models: [{ id: 'kimi-for-coding', effort_levels: ['low', 'high'] }],
      unknown_command: 'prompt',
      unavailable: [],
    })
    rpcMock.mockResolvedValueOnce(kimi).mockResolvedValueOnce(kimi)
    await runCli(['commands', '@w'])
    const text = loggedLines().join('\n')
    expect(text).toContain('Launch settings now: model=default effort=default swarm=on')
    expect(text).toContain(
      '  swarm  studio --swarm | --no-swarm -> launch environment KIMI_CODE_SWARM=1 (on) / KIMI_CODE_SWARM=0 (off) · values: on, off (capability)'
    )
    expect(text).toContain('  (none known)')
    expect(text).toContain('  effort levels of kimi-for-coding: low, high')
    expect(text).toContain('sends them to the model as a prompt, so only known or observed names')
    expect(text).not.toContain('Unavailable:')
    vi.mocked(console.log).mockClear()
    await runCli(['commands', '@w', '--json'])
    expect(JSON.parse(loggedLines().join('\n'))).toEqual(kimi)
  })
})

describe('launch options on recruit, handoff and switch', () => {
  it('sends --effort and --swarm / --no-swarm, and leaves them out when absent', async () => {
    rpcMock.mockResolvedValue(node({ effort: 'max', swarm: true }))
    await runCli([
      'recruit',
      '--name',
      'w',
      '--preset',
      'kimi',
      '--model',
      'k2',
      '--effort',
      'max',
      '--swarm',
    ])
    await runCli(['recruit', '--name', 'w', '--no-swarm'])
    await runCli(['recruit', '--name', 'w'])
    const bodies = rpcMock.mock.calls.map((call) => call[1] as Record<string, unknown>)
    expect(bodies[0]).toMatchObject({
      name: 'w',
      preset: 'kimi',
      model: 'k2',
      effort: 'max',
      swarm: true,
    })
    expect(bodies[1]).toMatchObject({ swarm: false })
    expect(bodies[1]).not.toHaveProperty('effort')
    expect(bodies[2]).not.toHaveProperty('effort')
    expect(bodies[2]).not.toHaveProperty('swarm')
    expect(loggedLines()[0]).toContain('preset=claude effort=max swarm=on status=running')
  })

  it('carries the options through self handoff and switch without touching other flags', async () => {
    const handoff: HandoffNodeResult = {
      node: node({ effort: 'max', swarm: false }),
      handoff_queued: true,
      previous_session_id: null,
      transcript_paths: [],
      handoff_file: null,
      handoff_state: null,
    }
    rpcMock.mockResolvedValue(handoff)
    await runCli(['handoff', '--model', 'opus', '--effort', 'max', '--note', 'n'])
    await runCli(['switch', '@w', '--preset', 'kimi', '--no-swarm', '--no-handoff'])
    const [self, other] = rpcMock.mock.calls.map((call) => call[1] as Record<string, unknown>)
    expect(self).toMatchObject({
      target: 'self',
      model: 'opus',
      effort: 'max',
      handoff: true,
      handoff_note: 'n',
    })
    expect(self).not.toHaveProperty('swarm')
    expect(other).toMatchObject({ target: '@w', preset: 'kimi', swarm: false, handoff: false })
    expect(other).not.toHaveProperty('effort')
    expect(loggedLines()[0]).toBe(
      'Handoff started for worker (n-worker) -> preset=claude model=opus mode=default effort=max swarm=off'
    )
  })

  const launchReply = (command: string, effort: string | null) => {
    const current = node({ effort })
    if (command === 'recruit') return current
    const result: HandoffNodeResult = {
      node: current,
      handoff_queued: true,
      previous_session_id: null,
      transcript_paths: [],
      handoff_file: null,
      handoff_state: null,
    }
    return result
  }

  it.each([
    { command: 'recruit', method: 'node.recruit', argv: ['recruit', '--name', 'w'] },
    { command: 'handoff', method: 'node.handoff', argv: ['handoff'] },
    { command: 'switch', method: 'node.handoff', argv: ['switch', '@w'] },
  ])('$command sends effort: null for --effort default, keeps --effort max, and omits absent --effort', async ({
    command,
    method,
    argv,
  }) => {
    rpcMock.mockResolvedValueOnce(launchReply(command, null))
    await runCli([...argv, '--effort', 'default'])
    rpcMock.mockResolvedValueOnce(launchReply(command, 'max'))
    await runCli([...argv, '--effort', 'max'])
    rpcMock.mockResolvedValueOnce(launchReply(command, null))
    await runCli(argv)

    expect(rpcMock.mock.calls.map((call) => call[0])).toEqual([method, method, method])
    const [cleared, explicit, omitted] = rpcMock.mock.calls.map(
      (call) => call[1] as Record<string, unknown>
    )
    expect(cleared).toHaveProperty('effort', null)
    expect(cleared).not.toHaveProperty('swarm')
    expect(explicit).toHaveProperty('effort', 'max')
    expect(omitted).not.toHaveProperty('effort')
    expect(loggedLines()[0]).not.toContain('effort=')
    expect(loggedLines()[1]).toContain('effort=max')
  })

  it('accepts --effort=default and trims whitespace, and shows <level|default> in switch usage', async () => {
    rpcMock.mockResolvedValue(launchReply('handoff', null))
    await runCli(['handoff', '--effort=default'])
    await runCli(['switch', '@w', '--effort', ' default '])
    expect(rpcMock.mock.calls.map((call) => (call[1] as Record<string, unknown>).effort)).toEqual([
      null,
      null,
    ])
    await expect(runCli(['switch'])).rejects.toThrow('[--effort <level|default>]')
  })

  it.each([
    [['recruit', '--name', 'w', '--swarm', '--no-swarm'], /cannot be combined/],
    [['recruit', '--name', 'w', '--effort'], /--effort requires a level/],
    [['switch', '@w', '--effort', ''], /--effort requires a level/],
    [['handoff', '--effort', '   '], /--effort requires a level/],
    [['handoff', '--swarm=on'], /--swarm takes no value/],
  ])('rejects %j before calling the kernel', async (argv, message) => {
    await expect(runCli(argv)).rejects.toThrow(message)
    expect(rpcMock).not.toHaveBeenCalled()
  })
})
