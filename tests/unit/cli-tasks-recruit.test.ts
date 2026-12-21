import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import type { AgentNode, ProjectTaskListResult } from '../../src/shared/types.ts'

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

const TASKS_RESULT: ProjectTaskListResult = {
  project: { id: 'p-1', name: 'agent-studio', root_dir: '/repo' },
  current_task_id: '1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e',
  tasks: [
    {
      id: '1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e',
      name: 'v0.7.x-multi-boss',
      is_current: true,
      node_count: 47,
      active_count: 12,
      unread_count: 3,
      pending_interaction_count: 1,
      escalated_count: 1,
      cwd: '/repo',
      latest_report: {
        id: 'r-1',
        title: 'QA Passed',
        node_name: 'PM-Docs',
        excerpt: 'v0.6.2 QA 47/47 passed, ready for release',
        created_at: Date.UTC(2026, 11, 13, 10, 20, 0),
      },
      updated_at: Date.UTC(2026, 11, 13, 10, 20, 0),
    },
    {
      id: '8f2c1d04-1111-2222-3333-444455556666',
      name: 'v0.6.3-restore',
      is_current: false,
      node_count: 5,
      active_count: 0,
      unread_count: 0,
      pending_interaction_count: 0,
      escalated_count: 0,
      cwd: '/repo',
      latest_report: null,
      updated_at: Date.UTC(2026, 11, 13, 9, 0, 0),
    },
  ],
}

const makeNode = (overrides: Partial<AgentNode> = {}): AgentNode => ({
  id: 'n-a1b2c3d4',
  task_id: '1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e',
  parent_id: 'n-root',
  name: 'worker-1',
  role: 'worker',
  emoji: null,
  preset_id: 'codex',
  model: null,
  mode: 'auto',
  startup_command: null,
  cwd: '/repo',
  status: 'idle',
  session_id: null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 1,
  updated_at: 1,
  ...overrides,
})

describe('studio tasks', () => {
  beforeEach(() => {
    rpcMock.mockReset()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('prints aligned ASCII task summaries for the current project', async () => {
    rpcMock.mockResolvedValueOnce(TASKS_RESULT)

    await runCli(['tasks'])

    expect(rpcMock).toHaveBeenCalledTimes(1)
    expect(rpcMock).toHaveBeenCalledWith('task.list')
    expect(
      vi
        .mocked(console.log)
        .mock.calls.map((c) => c[0])
        .join('\n')
    ).toBe(
      [
        'Project: agent-studio (/repo)',
        '* v0.7.x-multi-boss [current] (1a7ae9c9) — nodes: 47 (12 active), unread: 3, waiting: 1 (escalated: 1)',
        '  cwd: /repo',
        '  report [2026-12-13T10:20:00.000Z] PM-Docs: v0.6.2 QA 47/47 passed, ready for release',
        '  v0.6.3-restore (8f2c1d04) — nodes: 5 (0 active), unread: 0, waiting: 0',
        '  cwd: /repo',
        '  report: (none)',
      ].join('\n')
    )
  })

  it('prints the raw task.list payload with --json', async () => {
    rpcMock.mockResolvedValueOnce(TASKS_RESULT)

    await runCli(['tasks', '--json'])

    expect(console.log).toHaveBeenCalledTimes(1)
    expect(console.log).toHaveBeenCalledWith(JSON.stringify(TASKS_RESULT, null, 2))
  })

  it('prints Unassigned tasks header when project is null', async () => {
    const unassigned: ProjectTaskListResult = {
      ...TASKS_RESULT,
      project: null,
      tasks: [
        {
          ...TASKS_RESULT.tasks[0]!,
          cwd: '/home/user/.agent-studio/tasks/1a7ae9c9/workspace',
        },
      ],
    }
    rpcMock.mockResolvedValueOnce(unassigned)

    await runCli(['tasks'])

    expect(
      vi
        .mocked(console.log)
        .mock.calls.map((c) => c[0])
        .join('\n')
    ).toBe(
      [
        'Unassigned tasks',
        '* v0.7.x-multi-boss [current] (1a7ae9c9) — nodes: 47 (12 active), unread: 3, waiting: 1 (escalated: 1)',
        '  cwd: /home/user/.agent-studio/tasks/1a7ae9c9/workspace',
        '  report [2026-12-13T10:20:00.000Z] PM-Docs: v0.6.2 QA 47/47 passed, ready for release',
      ].join('\n')
    )
  })

  it('passes through project:null with --json and omits empty root_dir parentheses', async () => {
    const unassigned: ProjectTaskListResult = { ...TASKS_RESULT, project: null }
    rpcMock.mockResolvedValueOnce(unassigned)
    await runCli(['tasks', '--json'])
    expect(console.log).toHaveBeenCalledWith(JSON.stringify(unassigned, null, 2))

    vi.mocked(console.log).mockClear()
    rpcMock.mockResolvedValueOnce({
      ...TASKS_RESULT,
      project: { id: 'p-meta', name: 'Metadata Only', root_dir: '' },
    })
    await runCli(['tasks'])
    expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe('Project: Metadata Only')
  })
})

describe('studio recruit --worktree', () => {
  beforeEach(() => {
    rpcMock.mockReset()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('rejects --base without --worktree before calling RPC', async () => {
    await expect(runCli(['recruit', '--name', 'w1', '--base', 'main'])).rejects.toThrow(
      '--base requires --worktree'
    )
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('rejects --worktree combined with --cwd before calling RPC', async () => {
    await expect(
      runCli(['recruit', '--name', 'w1', '--worktree', '--cwd', '/repo/sub'])
    ).rejects.toThrow('--worktree cannot be combined with --cwd')
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('passes worktree and worktree_base and prints cwd and branch', async () => {
    rpcMock.mockResolvedValueOnce(
      makeNode({
        cwd: '/repo/.agent-studio/tasks/1a7ae9c9/worktrees/worker-1-a1b2c3d4',
        worktree_managed: true,
        worktree_branch: 'studio/multi-boss/worker-1-a1b2c3d4',
        worktree_base: 'develop',
      })
    )

    await runCli([
      'recruit',
      '--name',
      'worker-1',
      '--worktree',
      '--base',
      'develop',
      '--worktree-repo-root',
      '/repo',
    ])

    expect(rpcMock).toHaveBeenCalledTimes(1)
    const [method, body] = rpcMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(method).toBe('node.recruit')
    expect(body.name).toBe('worker-1')
    expect(body.worktree).toBe(true)
    expect(body.worktree_base).toBe('develop')
    expect(body.worktree_repo_root).toBe('/repo')
    const output = vi
      .mocked(console.log)
      .mock.calls.map((c) => c[0])
      .join('\n')
    expect(output).toContain(
      '  cwd=/repo/.agent-studio/tasks/1a7ae9c9/worktrees/worker-1-a1b2c3d4 branch=studio/multi-boss/worker-1-a1b2c3d4'
    )
  })

  it('exposes cwd and branch in --json output when the node has a worktree branch', async () => {
    const node = makeNode({
      cwd: '/repo/.agent-studio/tasks/1a7ae9c9/worktrees/worker-1-a1b2c3d4',
      worktree_managed: true,
      worktree_branch: 'studio/multi-boss/worker-1-a1b2c3d4',
      worktree_base: null,
    })
    rpcMock.mockResolvedValueOnce(node)

    await runCli(['recruit', 'worker-1', '--worktree', '--json'])

    const [, body] = rpcMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(body.worktree).toBe(true)
    expect(body.worktree_base).toBeUndefined()
    expect(console.log).toHaveBeenCalledTimes(1)
    const parsed = JSON.parse(vi.mocked(console.log).mock.calls[0]?.[0] as string) as Record<
      string,
      unknown
    >
    expect(parsed.cwd).toBe(node.cwd)
    expect(parsed.branch).toBe('studio/multi-boss/worker-1-a1b2c3d4')
  })

  it('keeps worktree disabled by default and omits the branch line', async () => {
    rpcMock.mockResolvedValueOnce(makeNode())

    await runCli(['recruit', '--name', 'worker-1'])

    const [, body] = rpcMock.mock.calls[0] as [string, Record<string, unknown>]
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('worktree')
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('worktree_base')
    const output = vi
      .mocked(console.log)
      .mock.calls.map((c) => c[0])
      .join('\n')
    expect(output).not.toContain('branch=')
  })
})
