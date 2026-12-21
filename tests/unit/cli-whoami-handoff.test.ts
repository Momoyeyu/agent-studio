import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import type { AgentNode, HandoffNodeResult, Project } from '../../src/shared/types.ts'

const rpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/client.ts', () => ({ rpc: rpcMock }))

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
  })
}

const loggedText = () =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => call[0])
    .join('\n')

const makeNode = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: 'n-root',
  task_id: 't-1',
  parent_id: null,
  name: 'leader',
  role: 'worker',
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default',
  startup_command: null,
  cwd: '/workspace',
  status: 'running',
  session_id: 's-1',
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 1,
  updated_at: 1,
  ...overrides,
})

const makeProject = (overrides: Partial<Project> = {}): Project => ({
  id: 'p-1',
  name: 'agent-studio',
  directories: ['/repo'],
  root_dir: '/repo',
  emoji: null,
  created_at: 1,
  updated_at: 1,
  ...overrides,
})

const makeHandoffResult = (overrides: Partial<HandoffNodeResult> = {}): HandoffNodeResult => ({
  node: makeNode(),
  handoff_queued: true,
  previous_session_id: 's-prev',
  transcript_paths: [],
  handoff_file: '/workspace/handoffs/handoff.md',
  handoff_state: null,
  ...overrides,
})

beforeEach(() => {
  rpcMock.mockReset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('studio whoami', () => {
  it('prints project=(none) for an unassigned task and preserves project:null in --json', async () => {
    const payload = {
      node: makeNode({ cwd: '/home/user/.agent-studio/tasks/t-1/workspace' }),
      parent: null,
      children: [],
      task: { id: 't-1', name: 'Independent' },
      project: null,
    }
    rpcMock.mockResolvedValueOnce(payload)

    await runCli(['whoami'])

    expect(rpcMock).toHaveBeenCalledWith('node.whoami')
    expect(loggedText()).toBe(
      [
        'leader (n-root) role=worker status=running',
        'task=Independent (t-1) project=(none) cwd=/home/user/.agent-studio/tasks/t-1/workspace',
        'parent=(none)',
        'children=(none)',
      ].join('\n')
    )

    vi.mocked(console.log).mockClear()
    rpcMock.mockResolvedValueOnce(payload)
    await runCli(['whoami', '--json'])
    expect(console.log).toHaveBeenCalledWith(JSON.stringify(payload, null, 2))
  })

  it('formats single, zero, and multi-directory projects cleanly', async () => {
    const cases: Array<{ project: Project; expected: string }> = [
      {
        project: makeProject(),
        expected: 'task=Task (t-1) project=agent-studio cwd=/workspace',
      },
      {
        project: makeProject({ name: 'Meta', directories: [], root_dir: '' }),
        expected: 'task=Task (t-1) project=Meta cwd=/workspace',
      },
      {
        project: makeProject({
          name: 'Multi',
          directories: ['/repo/a', '/repo/b', '/repo/c'],
          root_dir: '/repo/a',
        }),
        expected: 'task=Task (t-1) project=Multi (/repo/a, 3 dirs) cwd=/workspace',
      },
    ]
    for (const { project, expected } of cases) {
      vi.mocked(console.log).mockClear()
      rpcMock.mockResolvedValueOnce({
        node: makeNode(),
        parent: null,
        children: [],
        task: { id: 't-1', name: 'Task' },
        project,
      })
      await runCli(['whoami'])
      expect(vi.mocked(console.log).mock.calls[1]?.[0]).toBe(expected)
    }
  })
})

describe('studio handoff / switch --cwd', () => {
  it('forwards optional --cwd on studio handoff and prints the resolved cwd', async () => {
    rpcMock.mockResolvedValueOnce(
      makeHandoffResult({ node: makeNode({ cwd: '/repo/packages/app' }) })
    )

    await runCli(['handoff', '--cwd', '/repo/packages/app', '--note', 'continue in app'])

    expect(rpcMock).toHaveBeenCalledTimes(1)
    const [method, body] = rpcMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(method).toBe('node.handoff')
    expect(body).toMatchObject({
      target: 'self',
      cwd: '/repo/packages/app',
      handoff: true,
      handoff_note: 'continue in app',
    })
    expect(loggedText()).toBe(
      [
        'Handoff started for leader (n-root) -> preset=claude mode=default',
        'handoff_file=/workspace/handoffs/handoff.md',
        'cwd=/repo/packages/app',
      ].join('\n')
    )
  })

  it('keeps the studio switch alias and forwards --cwd with or without --no-handoff', async () => {
    rpcMock.mockResolvedValueOnce(
      makeHandoffResult({ node: makeNode({ id: 'n-worker', name: 'worker', cwd: '/repo/b' }) })
    )
    await runCli(['switch', '@worker', '--cwd', '/repo/b'])
    expect(rpcMock.mock.calls[0]?.[1]).toMatchObject({
      target: '@worker',
      cwd: '/repo/b',
      handoff: true,
    })

    vi.mocked(console.log).mockClear()
    rpcMock.mockResolvedValueOnce(
      makeHandoffResult({
        node: makeNode({ id: 'n-worker', name: 'worker', cwd: '/repo/b' }),
        handoff_queued: false,
        handoff_file: null,
      })
    )
    await runCli(['switch', '@worker', '--cwd', '/repo/b', '--no-handoff'])
    expect(rpcMock.mock.calls[1]?.[1]).toMatchObject({
      target: '@worker',
      cwd: '/repo/b',
      handoff: false,
    })
    expect(loggedText()).toBe(
      ['Switched worker (n-worker) -> preset=claude mode=default (no handoff)', 'cwd=/repo/b'].join(
        '\n'
      )
    )
  })

  it('omits cwd when not provided and keeps handoff --no-handoff rejected', async () => {
    rpcMock.mockResolvedValueOnce(makeHandoffResult())

    await runCli(['handoff'])

    const body = rpcMock.mock.calls[0]?.[1] as Record<string, unknown>
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('cwd')
    expect(loggedText()).not.toContain('cwd=')
    await expect(runCli(['handoff', '--no-handoff'])).rejects.toThrow(
      '--no-handoff is not supported'
    )
  })
})
