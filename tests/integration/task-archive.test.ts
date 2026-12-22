import { execFile } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { readLastBackupRecord } from '../../src/kernel/db-backup.ts'
import { getNodeDraft } from '../../src/kernel/db-drafts.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type {
  AgentNode,
  Project,
  StudioEvent,
  StudioSnapshot,
  Task,
} from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>
type TasksEvent = Extract<StudioEvent, { type: 'tasks' }>
type RpcResponse<T> = { ok: true; data: T } | { ok: false; error: string }

const execFileAsync = promisify(execFile)
const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-session-cli.mjs')
const cliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')
const tasksEvent = (project_id: string | null, ...tasks: Task[]): TasksEvent => ({
  type: 'tasks',
  project_id,
  tasks,
})

describe('task archive over the kernel control server', () => {
  let dir: string
  let kernel: Kernel
  let socket: WebSocket | undefined

  const boot = () =>
    bootstrapKernel({
      dbPath: join(dir, 'studio.db'),
      masterToken: 'archive-test-master',
      autoRestore: false,
    })

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-task-archive-')))
    kernel = await boot()
    kernel.service.upsertPreset({
      id: 'fake-claude',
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
    const cwd = join(dir, name)
    mkdirSync(cwd)
    return rpc<Project>('project.create', { name, root_dir: cwd })
  }

  const createTask = async (name: string, projectId: string | null = null) => {
    const { task, root } = await rpc<{ task: Task; root: AgentNode }>('task.create', {
      name,
      root_name: name,
      project_id: projectId,
      preset_id: 'fake-claude',
    })
    await expect
      .poll(() => kernel.pty.getHistory(root), { timeout: 5000 })
      .toContain(`SESSION_READY[${name}]`)
    await expect
      .poll(() => kernel.db.getNode(root.id)?.session_id, { timeout: 5000 })
      .toMatch(/^[0-9a-f-]{36}$/)
    const trackedRoot = kernel.db.getNode(root.id)!
    expect(kernel.pty.getHistory(root)).toContain(
      `SESSION_READY[${name}] ${trackedRoot.session_id}`
    )
    return { task, root: trackedRoot }
  }

  const setArchived = (id: string, archived: boolean) =>
    rpc<Task>('task.setArchived', { id, archived })
  const pin = (id: string) => rpc<Task>('task.setPinned', { id, pinned: true })
  const snapshot = () => rpc<StudioSnapshot>('snapshot')

  const observeTasks = async () => {
    const url = new URL('/ws', kernel.server.url)
    url.protocol = 'ws:'
    url.searchParams.set('token', kernel.masterToken)
    url.searchParams.set('subscribe', '__none__')
    const events: TasksEvent[] = []
    socket = new WebSocket(url)
    socket.on('message', (raw) => {
      const event = JSON.parse(raw.toString()) as StudioEvent
      if (event.type === 'tasks') events.push(event)
    })
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
    return events
  }

  const expectTasks = async (events: TasksEvent[], ...expected: TasksEvent[]) => {
    await expect.poll(() => events, { timeout: 5000 }).toEqual(expected)
    events.length = 0
  }

  const reopen = async () => {
    socket?.terminate()
    socket = undefined
    await kernel.shutdown()
    kernel = await boot()
    return snapshot()
  }

  const storedHistory = (node: AgentNode) => ({
    messages: kernel.db.listMessages(node.task_id, node.id),
    reports: kernel.db.listUserReports(node.task_id),
    draft: getNodeDraft(kernel.db.db, node.id),
  })

  it('archives and restores a task while retaining its live PTY, manifest, history and draft', async () => {
    const { task, root } = await createTask('worker')
    const cwd = realpathSync(join(task.storage_dir!, 'workspace'))
    const identity = { id: root.id, task_id: task.id, cwd, session_id: root.session_id }
    expect(kernel.pty.getHistory(root)).toContain(`CWD_CHECK[${root.name}]=${cwd}`)
    const pid = kernel.pty.liveNodes.get(root.id)?.proc.pid
    expect(pid).toBeGreaterThan(0)
    const manifestPath = join(task.storage_dir!, 'task.json')
    const oldTime = new Date('2020-01-01T00:00:00Z')
    utimesSync(manifestPath, oldTime, oldTime)
    const manifest = readFileSync(manifestPath, 'utf8')
    const manifestMtime = statSync(manifestPath).mtimeMs

    const message = kernel.db.insertMessage({
      task_id: task.id,
      to_node_id: root.id,
      from_node_id: null,
      kind: 'user',
      body: 'Earlier message',
    })
    kernel.db.setMessageDelivery(message.id, 'delivered')
    await execFileAsync(process.execPath, [cliPath, 'report', '--user', 'Earlier report'], {
      env: {
        ...process.env,
        AGENT_STUDIO_URL: kernel.server.url,
        AGENT_STUDIO_NODE_ID: root.id,
        AGENT_STUDIO_TOKEN: kernel.db.getNodeAuthToken(root.id)!,
      },
      timeout: 5000,
    })
    await rpc('terminal.input', { node_id: root.id, data: 'keep this draft' })
    await expect
      .poll(() => getNodeDraft(kernel.db.db, root.id)?.content, { timeout: 5000 })
      .toBe('keep this draft')
    const before = storedHistory(root)
    expect(before.messages).toMatchObject([{ id: message.id, delivery: 'delivered' }])
    expect(before.reports).toMatchObject([{ body: 'Earlier report' }])

    const events = await observeTasks()
    const archived = await setArchived(task.id, true)
    expect(archived).toEqual({
      ...task,
      archived_at: expect.any(Number),
      updated_at: expect.any(Number),
    })
    await expectTasks(events, tasksEvent(null, archived))
    expect(await snapshot()).toMatchObject({ tasks: [archived], nodes: [identity] })
    expect(storedHistory(root)).toEqual(before)

    await rpc('terminal.input', { node_id: root.id, data: '\r' })
    await expect
      .poll(() => kernel.pty.getHistory(root), { timeout: 5000 })
      .toContain(`ACK[${root.name}] keep this draft`)
    expect(kernel.pty.liveNodes.get(root.id)?.proc.pid).toBe(pid)

    const restored = await setArchived(task.id, false)
    expect(restored).toEqual({ ...archived, archived_at: null, updated_at: expect.any(Number) })
    await expectTasks(events, tasksEvent(null, restored))
    expect(await setArchived(task.id, false)).toEqual(restored)
    expect(await snapshot()).toMatchObject({ tasks: [restored], nodes: [identity] })
    expect(storedHistory(root)).toMatchObject({
      messages: before.messages,
      reports: before.reports,
    })
    expect(readFileSync(manifestPath, 'utf8')).toBe(manifest)
    expect(statSync(manifestPath).mtimeMs).toBe(manifestMtime)
    expect(kernel.pty.liveNodes.get(root.id)?.proc.pid).toBe(pid)
  })

  it('rejects non-master or invalid writes and orders rapid archive and restore transitions', async () => {
    const { task, root } = await createTask('rapid')
    const events = await observeTasks()
    const body = { id: task.id, archived: true }
    expect(
      await request('task.setArchived', body, kernel.db.getNodeAuthToken(root.id)!)
    ).toMatchObject({ status: 401, ok: false, error: expect.stringMatching(/desktop\/master/) })
    expect(await request('task.setArchived', { ...body, archived: 'true' })).toMatchObject({
      status: 400,
      ok: false,
      error: 'archived must be a boolean',
    })
    expect(kernel.db.getTask(task.id)).toEqual(task)

    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const expected: TasksEvent[] = []
    let current = task
    try {
      for (const archived of [true, false, true]) {
        const next = await setArchived(task.id, archived)
        expect(next.archived_at).toBe(archived ? next.updated_at : null)
        expect(next.updated_at).toBeGreaterThan(current.updated_at)
        expected.push(tasksEvent(null, next))
        current = next
      }
    } finally {
      clock.mockRestore()
    }
    await expectTasks(events, ...expected)
    expect(await setArchived(task.id, true)).toEqual(current)
    const firstArchive = expected[0]!.tasks[0]!.archived_at!
    expect(current.archived_at).toBeGreaterThan(firstArchive)
    const undo = { id: task.id, archived: false, expected_archived_at: firstArchive }
    expect(await request('task.setArchived', undo)).toMatchObject({
      status: 400,
      ok: false,
      code: 'task_archive_changed',
    })
    expect(
      await request('task.setArchived', { ...undo, expected_archived_at: 'stale' })
    ).toMatchObject({
      status: 400,
      ok: false,
    })
    expect((await snapshot()).tasks).toEqual([current])
    const restored = await rpc<Task>('task.setArchived', {
      ...undo,
      expected_archived_at: current.archived_at,
    })
    expect(restored.archived_at).toBeNull()
    expect((await snapshot()).tasks).toEqual([restored])
    expect(
      await request('task.setArchived', { ...undo, expected_archived_at: current.archived_at })
    ).toMatchObject({
      status: 400,
      ok: false,
      code: 'task_archive_changed',
    })
  })

  it('preserves archive and pin order through project moves, detachment, backup and reopen', async () => {
    const source = await createProject('source')
    const destination = await createProject('destination')
    const { task, root } = await createTask('moving', source.id)
    const { task: peer } = await createTask('peer', source.id)
    const pinned = await pin(task.id)
    const pinnedPeer = await pin(peer.id)
    expect(pinnedPeer.pinned_at).toBeGreaterThan(pinned.pinned_at!)
    const archived = await setArchived(task.id, true)
    expect(archived.pinned_at).toBe(pinned.pinned_at)

    const events = await observeTasks()
    const moved = await rpc<Task>('task.move', { id: task.id, project_id: destination.id })
    expect(moved).toEqual({
      ...archived,
      project_id: destination.id,
      updated_at: expect.any(Number),
    })
    await expectTasks(events, tasksEvent(destination.id, moved), tasksEvent(source.id, pinnedPeer))

    await rpc('project.delete', { id: destination.id })
    const detached = kernel.db.getTask(task.id)!
    expect(detached).toEqual({ ...moved, project_id: null, updated_at: expect.any(Number) })
    await expectTasks(events, tasksEvent(null, detached), tasksEvent(destination.id))

    const reopened = await reopen()
    const rootIdentity = { id: root.id, cwd: source.root_dir, session_id: root.session_id }
    expect(reopened.projects.map(({ id }) => id)).toEqual([source.id])
    expect(reopened.nodes).toContainEqual(expect.objectContaining(rootIdentity))
    expect(reopened.tasks).toHaveLength(2)
    expect(reopened.tasks).toEqual(expect.arrayContaining([detached, pinnedPeer]))

    const backupsDir = join(dir, 'backups')
    const record = readLastBackupRecord(backupsDir)
    expect(record?.counts).toMatchObject({ tasks: 2, nodes: 2 })
    const backup = new DatabaseSync(join(backupsDir, record!.file), { readOnly: true })
    try {
      const taskById = backup.prepare('SELECT * FROM tasks WHERE id = ?')
      expect(taskById.get(task.id)).toEqual(detached)
      expect(taskById.get(peer.id)).toEqual(pinnedPeer)
      expect(
        backup.prepare('SELECT id, cwd, session_id FROM nodes WHERE id = ?').get(root.id)
      ).toEqual(rootIdentity)
    } finally {
      backup.close()
    }

    const independentEvents = await observeTasks()
    const restored = await rpc<Task>('task.setArchived', {
      id: task.id,
      archived: false,
      expected_archived_at: archived.archived_at,
    })
    expect(restored).toEqual({ ...detached, archived_at: null, updated_at: expect.any(Number) })
    await expectTasks(independentEvents, tasksEvent(null, restored))
    const active = await reopen()
    expect(active.tasks).toHaveLength(2)
    expect(active.tasks).toEqual(expect.arrayContaining([restored, pinnedPeer]))
    expect(active.nodes).toContainEqual(expect.objectContaining(rootIdentity))
  })
})
