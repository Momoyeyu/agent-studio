import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { upsertNodeDraft } from '../../src/kernel/db-drafts.ts'
import { createNodeEnvProvider } from '../../src/kernel/node-env.ts'
import { defaultDbPath, resolveTaskStorageDir, studioHome } from '../../src/kernel/paths.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { buildSpawnEnv } from '../../src/kernel/pty-process.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, Task } from '../../src/shared/types.ts'

const tempDirs: string[] = []
const databases: StudioDb[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const makeDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-task-scope-')))
  tempDirs.push(dir)
  return dir
}

const createHarness = () => {
  const db = new StudioDb(':memory:')
  databases.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = vi.fn(async () => {})
  pty.stop = vi.fn(async () => {})
  const events: Array<{ type: string; scope?: string | null; ids?: string[] }> = []
  const service = new StudioService(db, pty, {
    projects: () => events.push({ type: 'projects' }),
    tasks: (projectId) =>
      events.push({
        type: 'tasks',
        scope: projectId,
        ids: db.listTasks(projectId).map((task) => task.id),
      }),
    nodes: (taskId, nodes) =>
      events.push({
        type: 'nodes',
        scope: taskId,
        ids: (nodes ?? db.listNodes(taskId)).map((node) => node.id),
      }),
    presets: () => {},
  })
  const master: CallerContext = { isMaster: true, node: null }
  const rpc = (method: string, body: Record<string, unknown>, ctx = master) =>
    dispatchRpc(method, body, ctx, { service, broadcast: () => {} })
  return { db, pty, service, events, rpc }
}

const manifest = (task: Task): Record<string, unknown> =>
  JSON.parse(readFileSync(join(resolveTaskStorageDir(task), 'task.json'), 'utf8'))

describe('project metadata and task storage', () => {
  it('creates an independent task at the isolated test home; no project is required', async () => {
    const { db, service, rpc } = createHarness()
    expect(studioHome()).toContain('studio-vitest-')
    expect(relative(realpathSync(tmpdir()), studioHome())).not.toMatch(/^\.\./)
    expect(defaultDbPath()).toBe(join(studioHome(), 'studio.db'))
    const { task, root } = await service.createTask({ name: 'solo', preset_id: 'claude' })
    const storage = join(studioHome(), 'tasks', task.id)
    expect(db.listProjects()).toEqual([])
    expect(task.project_id).toBeNull()
    expect(task.storage_dir).toBe(storage)
    expect(root.cwd).toBe(realpathSync(join(storage, 'workspace')))
    for (const part of ['logs', 'handoffs', 'clipboard', 'worktrees', 'workspace']) {
      expect(existsSync(join(storage, part))).toBe(true)
    }
    expect(manifest(task)).toMatchObject({ id: task.id, project_id: null, storage_dir: storage })
    expect(await rpc('task.list', {}, { isMaster: false, node: root })).toMatchObject({
      project: null,
      tasks: [{ id: task.id }],
    })
    expect(await rpc('node.whoami', {}, { isMaster: false, node: root })).toMatchObject({
      project: null,
      task: { id: task.id },
    })
  })

  it('supports zero-directory projects and ordered, deduplicated directory updates', async () => {
    const { service, db } = createHarness()
    const a = makeDir()
    const b = makeDir()
    const zero = service.createProject({ name: 'Zero' })
    const another = service.createProject({ name: 'Other', root_dir: a, directories: [] })
    expect(zero.directories).toEqual([])
    expect(another.directories).toEqual([])
    expect(db.listProjects()).toHaveLength(2)
    const original = await service.createTask({
      preset_id: 'claude',
      project_id: zero.id,
      name: 'workspace',
    })
    expect(original.root.cwd).toBe(
      realpathSync(join(resolveTaskStorageDir(original.task), 'workspace'))
    )
    const firstUpdate = service.updateProject({
      id: zero.id,
      directories: [a, join(a, '.'), b],
      emoji: '🌱',
    })
    expect(firstUpdate).toMatchObject({ directories: [a, b], root_dir: a, emoji: '🌱' })
    const first = await service.createTask({ preset_id: 'claude', project_id: zero.id, name: 'A' })
    expect(first.root.cwd).toBe(a)
    const secondUpdate = service.updateProject({
      id: zero.id,
      directories: [b, a],
      name: 'Renamed',
      emoji: null,
    })
    expect(secondUpdate).toMatchObject({
      directories: [b, a],
      root_dir: b,
      name: 'Renamed',
      emoji: null,
    })
    const second = await service.createTask({ preset_id: 'claude', project_id: zero.id, name: 'B' })
    expect(second.root.cwd).toBe(b)
    const explicit = await service.createTask({
      preset_id: 'claude',
      project_id: zero.id,
      name: 'override',
      cwd: a,
    })
    expect(explicit.root.cwd).toBe(a)
    expect(db.getNode(first.root.id)?.cwd).toBe(a)
    expect(db.getNode(original.root.id)?.cwd).toBe(original.root.cwd)
    expect(existsSync(join(a, '.agent-studio'))).toBe(false)
    expect(existsSync(join(b, '.agent-studio'))).toBe(false)
    const file = join(a, 'not-dir')
    writeFileSync(file, 'file')
    await expect(
      service.createTask({ preset_id: 'claude', name: 'file', cwd: file })
    ).rejects.toThrow(/directory/i)
    rmSync(b, { recursive: true, force: true })
    await expect(
      service.createTask({ preset_id: 'claude', project_id: zero.id, name: 'missing primary' })
    ).rejects.toThrow(/Project directory is unavailable/)
  })

  it('moves only task metadata and broadcasts destination then source, retaining agents, drafts, logs and reports', async () => {
    const { service, pty, db, events, rpc } = createHarness()
    const first = service.createProject({ name: 'A', root_dir: makeDir() })
    const second = service.createProject({ name: 'B', root_dir: makeDir() })
    const { task, root } = await service.createTask({
      preset_id: 'claude',
      project_id: first.id,
      name: 'occupied',
      session_id: 'original-session',
    })
    db.updateNode(root.id, { status: 'idle' })
    upsertNodeDraft(db.db, root.id, task.id, 'human draft')
    const report = service.createUserReport({
      node_id: root.id,
      title: 'Old report',
      body: 'keep me',
    })
    const log = pty.getLogFileInfo(root).path
    writeFileSync(log, 'terminal history\n')
    const nodeBefore = db.getNode(root.id)
    const token = db.getNodeAuthToken(root.id)
    const storage = task.storage_dir
    vi.mocked(pty.start).mockClear()
    events.length = 0

    expect(await rpc('task.move', { id: task.id, project_id: second.id })).toMatchObject({
      project_id: second.id,
      storage_dir: storage,
    })
    expect(events).toEqual([
      { type: 'tasks', scope: second.id, ids: [task.id] },
      { type: 'tasks', scope: first.id, ids: [] },
    ])
    events.length = 0
    service.moveTask({ id: task.id, project_id: second.id })
    expect(events).toEqual([])
    await rpc('project.delete', { id: second.id })
    expect(events).toEqual([
      { type: 'tasks', scope: null, ids: [task.id] },
      { type: 'tasks', scope: second.id, ids: [] },
      { type: 'projects' },
    ])
    expect(db.getTask(task.id)).toMatchObject({ storage_dir: storage, project_id: null })
    expect(db.getNode(root.id)).toEqual(nodeBefore)
    expect(db.getNodeAuthToken(root.id)).toBe(token)
    expect(db.db.prepare('SELECT content FROM node_drafts WHERE node_id = ?').get(root.id)).toEqual(
      { content: 'human draft' }
    )
    expect(db.listUserReports(task.id).map((r) => r.id)).toEqual([report.id])
    expect(pty.getHistory(root)).toContain('terminal history')
    expect(pty.getLogFileInfo(root).path).toBe(log)
    expect(manifest(task)).toMatchObject({ storage_dir: storage, project_id: null })
    expect(pty.start).not.toHaveBeenCalled()
    expect(pty.stop).not.toHaveBeenCalled()
    await expect(rpc('task.move', { id: task.id, project_id: 'missing' })).rejects.toThrow(
      /Project not found/
    )
    await expect(
      rpc('task.move', { id: task.id, project_id: first.id }, { isMaster: false, node: root })
    ).rejects.toThrow(/master/)
    expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('deletes a task or explicitly cascades a project after stopping only its own nodes', async () => {
    const { service, pty, db, events } = createHarness()
    const project = service.createProject({ name: 'project' })
    const first = await service.createTask({
      preset_id: 'claude',
      project_id: project.id,
      name: 'first',
    })
    const second = await service.createTask({
      preset_id: 'claude',
      project_id: project.id,
      name: 'second',
    })
    const standalone = await service.createTask({ preset_id: 'claude', name: 'independent' })
    const child = await service.recruit({ task_id: first.task.id, name: 'child', start: false })
    events.length = 0
    await service.deleteTask(first.task.id)
    expect(events).toEqual([
      { type: 'tasks', scope: project.id, ids: [second.task.id] },
      { type: 'nodes', scope: first.task.id, ids: [] },
    ])
    expect(pty.stop).toHaveBeenCalledWith(first.root.id)
    expect(pty.stop).toHaveBeenCalledWith(child.id)
    events.length = 0
    await service.deleteProject(project.id, true)
    expect(events).toEqual([
      { type: 'tasks', scope: project.id, ids: [] },
      { type: 'nodes', scope: second.task.id, ids: [] },
      { type: 'projects' },
    ])
    expect(pty.stop).toHaveBeenCalledWith(second.root.id)
    expect(pty.stop).not.toHaveBeenCalledWith(standalone.root.id)
    expect(db.listTasks()).toEqual([standalone.task])
    expect(db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it.each([
    'task',
    'project',
  ])('drains final PTY writes before removing %s storage', async (scope) => {
    const { service, pty } = createHarness()
    const project = service.createProject({ name: 'pending-log' })
    const { task, root } = await service.createTask({
      project_id: project.id,
      name: 'pending-log',
      preset_id: 'claude',
    })
    const logPath = pty.output.logPathFor(root)
    const warn = vi.spyOn(console, 'warn')
    const flush = vi.spyOn(pty, 'flushPendingLogs')
    vi.mocked(pty.stop).mockImplementationOnce(async () => {
      pty.output.queueLogWrite({ nodeId: root.id, logPath }, 'final output')
    })
    if (scope === 'task') await service.deleteTask(task.id)
    else await service.deleteProject(project.id, true)
    // Force any missed batch to settle now rather than relying on the flush timer.
    await pty.output.flushPendingLogs(root.id)
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining(`log write failed for ${root.id}`)
    )
    expect(flush).toHaveBeenCalledExactlyOnceWith(root.id)
  })

  it('prevents a concurrent move from silently losing a task during explicit project deletion', async () => {
    const { service, pty, db } = createHarness()
    const project = service.createProject({ name: 'delete' })
    const { task } = await service.createTask({
      preset_id: 'claude',
      name: 'target',
      project_id: project.id,
    })
    let releaseStop = () => {}
    vi.mocked(pty.stop).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseStop = resolve
        })
    )
    const deleting = service.deleteProject(project.id, true)
    expect(() => service.moveTask({ id: task.id, project_id: null })).toThrow(/being deleted/)
    releaseStop()
    await deleting
    expect(db.getTask(task.id)).toBeUndefined()
  })

  it('injects authoritative project metadata on subsequent spawns and clears inherited or preset values', async () => {
    const { service, db } = createHarness()
    const a = makeDir()
    const b = makeDir()
    const project = service.createProject({ name: 'Project', directories: [a, b] })
    const empty = service.createProject({ name: 'Metadata only' })
    const { task, root } = await service.createTask({
      preset_id: 'claude',
      project_id: project.id,
      name: 'target',
    })
    vi.stubEnv('AGENT_STUDIO_PROJECT_ID', 'inherited')
    vi.stubEnv('AGENT_STUDIO_PROJECT_DIRS', 'inherited')
    const provider = createNodeEnvProvider(
      db,
      join(studioHome(), 'bin'),
      Promise.resolve(''),
      () => 'http://127.0.0.1'
    )
    const envFor = async (node: AgentNode) =>
      buildSpawnEnv(await provider(node), {
        AGENT_STUDIO_PROJECT_ID: 'preset',
        AGENT_STUDIO_PROJECT_DIRS: 'preset',
      })
    expect(await envFor(root)).toMatchObject({
      AGENT_STUDIO_PROJECT_ID: project.id,
      AGENT_STUDIO_PROJECT_DIRS: JSON.stringify([a, b]),
    })
    service.moveTask({ id: task.id, project_id: empty.id })
    const metadata = await envFor(root)
    expect(metadata.AGENT_STUDIO_PROJECT_ID).toBe(empty.id)
    expect(metadata.AGENT_STUDIO_PROJECT_DIRS).toBeUndefined()
    service.moveTask({ id: task.id, project_id: null })
    const independent = await envFor(root)
    expect(independent.AGENT_STUDIO_PROJECT_ID).toBeUndefined()
    expect(independent.AGENT_STUDIO_PROJECT_DIRS).toBeUndefined()
  })
})
