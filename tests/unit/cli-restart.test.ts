import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'
import { type CallerContext, dispatchRpc, type RpcDeps } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const rpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/client.ts', () => ({ rpc: rpcMock }))

const tempDirs: string[] = []

afterEach(() => {
  rpcMock.mockReset()
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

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

const RESTARTED_NODE: AgentNode = {
  id: 'n-worker1',
  task_id: '11111111-1111-4111-8111-111111111111',
  parent_id: 'n-leader1',
  name: 'worker-1',
  role: 'worker',
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default',
  startup_command: null,
  cwd: '/repo',
  status: 'idle',
  session_id: '22222222-2222-4222-8222-222222222222',
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 1,
  updated_at: 2,
}

describe('studio restart CLI', () => {
  it('dispatches studio restart <target> --json to node.restart', async () => {
    rpcMock.mockResolvedValue(RESTARTED_NODE)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await runCli(['restart', 'worker-1', '--json'])
    expect(rpcMock).toHaveBeenCalledWith('node.restart', { target: 'worker-1' })
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(RESTARTED_NODE, null, 2))
  })

  it('supports self target and human-readable output', async () => {
    rpcMock.mockResolvedValue(RESTARTED_NODE)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await runCli(['restart', 'self'])
    expect(rpcMock).toHaveBeenCalledWith('node.restart', { target: 'self' })
    expect(logSpy).toHaveBeenCalledWith('worker-1 (n-worker1) -> idle')
  })

  it('rejects missing target with usage and never calls the kernel', async () => {
    await expect(runCli(['restart'])).rejects.toThrow('Usage: studio restart <target>')
    expect(rpcMock).not.toHaveBeenCalled()
  })

  it('dispatches studio start <target> --json to node.start', async () => {
    rpcMock.mockResolvedValue(RESTARTED_NODE)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await runCli(['start', 'worker-1', '--json'])
    expect(rpcMock).toHaveBeenCalledWith('node.start', { target: 'worker-1' })
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(RESTARTED_NODE, null, 2))
  })

  it('removes studio stop from the command registry and rejects it as an unknown command', async () => {
    expect(COMMANDS.stop).toBeUndefined()
    await expect(runCli(['stop', 'worker-1'])).rejects.toThrow('Unknown command "stop"')
    expect(rpcMock).not.toHaveBeenCalled()
  })
})

describe('node.restart RPC permission matrix', () => {
  const setup = async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-restart-'))
    tempDirs.push(rootDir)
    const db = new StudioDb(':memory:')
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    const startSpy = vi.spyOn(pty, 'start').mockResolvedValue()
    const stopSpy = vi.spyOn(pty, 'stop').mockResolvedValue()
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const deps: RpcDeps = { service, broadcast: () => {} }
    const master: CallerContext = { isMaster: true, node: null }
    const project = service.createProject({ name: 'restart', root_dir: rootDir })
    const taskA = await service.createTask({
      project_id: project.id,
      name: 'task-a',
      preset_id: 'claude',
      root_name: 'leader-a',
    })
    const taskB = await service.createTask({
      project_id: project.id,
      name: 'task-b',
      preset_id: 'claude',
      root_name: 'leader-b',
    })
    const childA = (await dispatchRpc(
      'node.recruit',
      { name: 'child-a', preset: 'claude' },
      { isMaster: false, node: taskA.root },
      deps
    )) as AgentNode
    const siblingA = (await dispatchRpc(
      'node.recruit',
      { name: 'sibling-a', preset: 'claude' },
      { isMaster: false, node: taskA.root },
      deps
    )) as AgentNode
    const leaderA = service.requireNode(taskA.root.id)
    const workerA = service.requireNode(childA.id)
    expect(leaderA.role).toBe('leader')
    expect(workerA.role).toBe('worker')
    startSpy.mockClear()
    stopSpy.mockClear()
    return { db, deps, master, taskA, taskB, leaderA, workerA, siblingA, startSpy, stopSpy }
  }

  it('allows same-task leader -> child restart and ignores spoofed body.task_id', async () => {
    const { db, deps, taskB, leaderA, workerA, startSpy, stopSpy } = await setup()
    try {
      const restarted = (await dispatchRpc(
        'node.restart',
        { target: workerA.name, task_id: taskB.task.id },
        { isMaster: false, node: leaderA },
        deps
      )) as AgentNode
      expect(restarted.id).toBe(workerA.id)
      expect(stopSpy).toHaveBeenCalledWith(workerA.id)
      expect(startSpy).toHaveBeenCalledWith(workerA.id, { applyModelOverride: false })
      expect(stopSpy.mock.invocationCallOrder[0]).toBeLessThan(
        startSpy.mock.invocationCallOrder[0] ?? 0
      )
    } finally {
      db.close()
    }
  })

  it('rejects cross-task restart even when the target node ID exists in another task', async () => {
    const { db, deps, leaderA, taskB, startSpy, stopSpy } = await setup()
    try {
      await expect(
        dispatchRpc(
          'node.restart',
          { target: taskB.root.id },
          { isMaster: false, node: leaderA },
          deps
        )
      ).rejects.toThrow(`Unknown node "${taskB.root.id}" in task ${leaderA.task_id}`)
      expect(stopSpy).not.toHaveBeenCalled()
      expect(startSpy).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('restricts worker restarts to descendants and blocks self, parent, peers, and cross-task targets', async () => {
    const { db, deps, workerA, siblingA, taskB, startSpy, stopSpy } = await setup()
    try {
      const workerCtx: CallerContext = { isMaster: false, node: workerA }
      for (const target of ['self', 'parent', siblingA.id]) {
        await expect(dispatchRpc('node.restart', { target }, workerCtx, deps)).rejects.toThrow(
          /descendant/i
        )
      }
      await expect(
        dispatchRpc('node.restart', { target: taskB.root.name }, workerCtx, deps)
      ).rejects.toThrow(`Unknown node "${taskB.root.name}" in task ${workerA.task_id}`)
      expect(stopSpy).not.toHaveBeenCalled()
      expect(startSpy).not.toHaveBeenCalled()

      const grandchild = (await dispatchRpc(
        'node.recruit',
        { name: 'grandchild-a', preset: 'claude' },
        workerCtx,
        deps
      )) as AgentNode
      startSpy.mockClear()
      const restarted = (await dispatchRpc(
        'node.restart',
        { target: grandchild.id },
        workerCtx,
        deps
      )) as AgentNode
      expect(restarted.id).toBe(grandchild.id)
      expect(stopSpy).toHaveBeenCalledTimes(1)
    } finally {
      db.close()
    }
  })

  it('requires master callers to pass task_id and rejects parent alias for root leaders', async () => {
    const { db, deps, master, leaderA, workerA, startSpy } = await setup()
    try {
      const masterRestart = (await dispatchRpc(
        'node.restart',
        { task_id: leaderA.task_id, target: workerA.id },
        master,
        deps
      )) as AgentNode
      expect(masterRestart.id).toBe(workerA.id)
      await expect(
        dispatchRpc('node.restart', { target: workerA.id }, master, deps)
      ).rejects.toThrow('task_id is required')
      await expect(
        dispatchRpc('node.restart', { target: 'parent' }, { isMaster: false, node: leaderA }, deps)
      ).rejects.toThrow('Root leader has no parent')
      expect(startSpy).toHaveBeenCalledTimes(1)
    } finally {
      db.close()
    }
  })

  it('rejects the removed node.stop RPC as an unknown method', async () => {
    const { db, deps, master, leaderA, workerA, startSpy, stopSpy } = await setup()
    try {
      await expect(
        dispatchRpc('node.stop', { task_id: leaderA.task_id, target: workerA.id }, master, deps)
      ).rejects.toThrow('Unknown RPC method: node.stop')
      expect(stopSpy).not.toHaveBeenCalled()
      expect(startSpy).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it('restarts a dormant node directly and preserves its session_id', async () => {
    const { db, deps, master, leaderA, workerA, startSpy, stopSpy } = await setup()
    try {
      const sessionId = '33333333-3333-4333-8333-333333333333'
      db.updateNode(workerA.id, { status: 'stopped', exit_code: 0, session_id: sessionId })
      const restarted = (await dispatchRpc(
        'node.restart',
        { task_id: leaderA.task_id, target: workerA.id },
        master,
        deps
      )) as AgentNode
      expect(restarted).toMatchObject({ id: workerA.id, session_id: sessionId })
      expect(stopSpy).toHaveBeenCalledWith(workerA.id)
      expect(startSpy).toHaveBeenCalledWith(workerA.id, { applyModelOverride: false })
      expect(db.getNode(workerA.id)?.session_id).toBe(sessionId)
    } finally {
      db.close()
    }
  })
})
