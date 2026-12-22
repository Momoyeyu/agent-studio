import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { studioHome } from '../../src/kernel/paths.ts'
import type {
  AgentNode,
  Project,
  StudioEvent,
  StudioSnapshot,
  Task,
} from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>
type TasksEvent = Extract<StudioEvent, { type: 'tasks' }>
type TasksEventPayload = { project_id: string | null; tasks: Pick<Task, 'id' | 'pinned_at'>[] }
type RpcResponse<T> = { ok: true; data: T } | { ok: false; error: string }

const execFileAsync = promisify(execFile)
const presetId = 'fake-claude'
const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-session-cli.mjs')
const cliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')

describe('task pinning over the kernel control server', () => {
  let dir: string
  let kernel: Kernel
  let socket: WebSocket | undefined

  const boot = () => bootstrapKernel({ dbPath: join(dir, 'studio.db'), autoRestore: false })

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-task-pinning-')))
    kernel = await boot()
    kernel.service.upsertPreset({
      id: presetId,
      base_preset_id: 'claude',
      display_name: 'Fake Claude',
      command: process.execPath,
      args: [fixturePath],
      env: { CLAUDE_CONFIG_DIR: join(dir, 'claude') },
    })
  })

  afterEach(async () => {
    socket?.terminate()
    socket = undefined
    try {
      await kernel?.shutdown()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  const request = async <T>(
    method: string,
    body: Record<string, unknown>,
    token = kernel.masterToken
  ) => {
    const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    return { status: res.status, ...((await res.json()) as RpcResponse<T>) }
  }

  const rpc = async <T>(method: string, body: Record<string, unknown> = {}): Promise<T> => {
    const response = await request<T>(method, body)
    if (!response.ok) throw new Error(`${method}: ${response.error}`)
    expect(response.status).toBe(200)
    return response.data
  }

  const createProject = (name: string) => {
    const rootDir = join(dir, name)
    mkdirSync(rootDir)
    return rpc<Project>('project.create', { name, root_dir: rootDir })
  }

  const createTask = async (name: string, projectId: string | null = null) => {
    const created = await rpc<{ task: Task; root: AgentNode }>('task.create', {
      name,
      root_name: name,
      project_id: projectId,
      preset_id: presetId,
    })
    await expect
      .poll(() => kernel.pty.getHistory(created.root), { timeout: 5000 })
      .toContain(`SESSION_READY[${name}]`)
    return created
  }

  const setPinned = (id: string, pinned: boolean) => rpc<Task>('task.setPinned', { id, pinned })

  const observeTasks = async () => {
    const url = new URL('/ws', kernel.server.url)
    url.protocol = 'ws:'
    url.searchParams.set('token', kernel.masterToken)
    const events: TasksEvent[] = []
    socket = new WebSocket(url)
    socket.on('message', (raw) => {
      const event = JSON.parse(raw.toString()) as StudioEvent
      if (event.type === 'tasks') events.push(event)
    })
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
    return events
  }

  const expectTasks = async (events: TasksEvent[], expected: TasksEventPayload[]) => {
    await expect.poll(() => events, { timeout: 5000 }).toMatchObject(expected)
    events.length = 0
  }

  const reopen = async () => {
    socket?.terminate()
    socket = undefined
    await kernel.shutdown()
    kernel = await boot()
    return rpc<StudioSnapshot>('snapshot')
  }

  it('orders same-millisecond writes, preserves repeated pins and keeps concurrent pins', async () => {
    const [{ task: first }, { task: second }, { task: third }, { task: fourth }] =
      await Promise.all([
        createTask('first'),
        createTask('second'),
        createTask('third'),
        createTask('fourth'),
      ])
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const pinnedFirst = await setPinned(first.id, true)
      const pinnedSecond = await setPinned(second.id, true)
      expect(pinnedFirst.pinned_at).toBe(now)
      expect(pinnedSecond.pinned_at).toBeGreaterThan(now)
      expect(await setPinned(first.id, true)).toEqual(pinnedFirst)

      const [pinnedThird, pinnedFourth] = await Promise.all([
        setPinned(third.id, true),
        setPinned(fourth.id, true),
      ])
      expect(pinnedThird.pinned_at).toBeGreaterThan(pinnedSecond.pinned_at!)
      expect(pinnedFourth.pinned_at).toBeGreaterThan(pinnedSecond.pinned_at!)
      expect(pinnedThird.pinned_at).not.toBe(pinnedFourth.pinned_at)
      const { tasks } = await rpc<StudioSnapshot>('snapshot')
      expect(tasks).toHaveLength(4)
      expect(tasks).toEqual(
        expect.arrayContaining([pinnedFirst, pinnedSecond, pinnedThird, pinnedFourth])
      )
      const unpinned = await setPinned(first.id, false)
      expect(await setPinned(first.id, false)).toEqual(unpinned)
    } finally {
      clock.mockRestore()
    }
  })

  it('preserves the pinned task and live root through project moves, detachment and reopen', async () => {
    const source = await createProject('source')
    const destination = await createProject('destination')
    const { task, root } = await createTask('moving', source.id)
    await expect
      .poll(() => kernel.db.getNode(root.id)?.session_id, { timeout: 5000 })
      .toMatch(/^[0-9a-f-]{36}$/)
    const sessionId = kernel.db.getNode(root.id)!.session_id
    const rootIdentity = { id: root.id, cwd: source.root_dir, session_id: sessionId }
    expect(kernel.pty.getHistory(root)).toContain(`SESSION_READY[${root.name}] ${sessionId}`)
    expect(kernel.pty.getHistory(root)).toContain(`CWD_CHECK[${root.name}]=${source.root_dir}`)
    const pid = kernel.pty.liveNodes.get(root.id)?.proc.pid
    expect(pid).toBeGreaterThan(0)

    const events = await observeTasks()
    const pinned = await setPinned(task.id, true)
    expect(pinned.pinned_at).toEqual(expect.any(Number))
    const taskIdentity = {
      id: task.id,
      storage_dir: join(studioHome(), 'tasks', task.id),
      root_node_id: root.id,
      pinned_at: pinned.pinned_at,
    }
    await expectTasks(events, [{ project_id: source.id, tasks: [taskIdentity] }])

    let previousProject: string | null = source.id
    for (const projectId of [destination.id, null, destination.id]) {
      const moved = await rpc<Task>('task.move', { id: task.id, project_id: projectId })
      expect(moved).toMatchObject({ ...taskIdentity, project_id: projectId })
      await expectTasks(events, [
        { project_id: projectId, tasks: [taskIdentity] },
        { project_id: previousProject, tasks: [] },
      ])
      previousProject = projectId
    }
    await rpc('project.delete', { id: destination.id })
    await expectTasks(events, [
      { project_id: null, tasks: [taskIdentity] },
      { project_id: destination.id, tasks: [] },
    ])

    expect(kernel.pty.liveNodes.get(root.id)?.proc.pid).toBe(pid)
    kernel.pty.writeInput(root.id, 'after-detach\r')
    await expect
      .poll(() => kernel.pty.getHistory(root), { timeout: 5000 })
      .toContain(`ACK[${root.name}] after-detach`)
    const { stdout } = await execFileAsync(process.execPath, [cliPath, 'whoami', '--json'], {
      env: {
        ...process.env,
        AGENT_STUDIO_URL: kernel.server.url,
        AGENT_STUDIO_NODE_ID: root.id,
        AGENT_STUDIO_TOKEN: kernel.db.getNodeAuthToken(root.id)!,
      },
      timeout: 5000,
    })
    expect(JSON.parse(stdout)).toMatchObject({
      project: null,
      task: { ...taskIdentity, project_id: null },
      node: { ...rootIdentity, task_id: task.id },
    })
    expect(
      JSON.parse(readFileSync(join(taskIdentity.storage_dir, 'task.json'), 'utf8'))
    ).toMatchObject({
      id: task.id,
      project_id: null,
      root_node_id: root.id,
      nodes: [rootIdentity],
    })

    const restored = await reopen()
    expect(restored.tasks).toMatchObject([{ ...taskIdentity, project_id: null }])
    expect(restored.nodes).toMatchObject([{ ...rootIdentity, task_id: task.id }])
  })

  it('rejects unauthorized and invalid writes, then persists unpin and deletion without stale tasks', async () => {
    const { task: survivor, root } = await createTask('survivor')
    const { task: removed } = await createTask('removed')
    const pinnedSurvivor = await setPinned(survivor.id, true)
    const pinnedRemoved = await setPinned(removed.id, true)
    const events = await observeTasks()

    const body = { id: survivor.id, pinned: false }
    expect(
      await request('task.setPinned', body, kernel.db.getNodeAuthToken(root.id)!)
    ).toMatchObject({
      status: 401,
      ok: false,
      error: expect.stringMatching(/desktop\/master permissions/),
    })
    expect(await request('task.setPinned', { ...body, pinned: 'false' })).toMatchObject({
      status: 400,
      ok: false,
      error: expect.stringMatching(/pinned must be a boolean/),
    })
    expect(kernel.db.getTask(survivor.id)).toEqual(pinnedSurvivor)

    const unpinned = await setPinned(survivor.id, false)
    expect(unpinned.pinned_at).toBeNull()
    await expectTasks(events, [{ project_id: null, tasks: [unpinned, pinnedRemoved] }])
    await rpc('task.delete', { id: removed.id })
    await expectTasks(events, [{ project_id: null, tasks: [unpinned] }])
    expect((await rpc<StudioSnapshot>('snapshot')).tasks).toEqual([unpinned])

    const restored = await reopen()
    expect(restored.tasks).toEqual([unpinned])
    expect(restored.nodes.map((node) => node.id)).toEqual([root.id])
  })
})
