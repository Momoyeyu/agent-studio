import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, ProjectTaskListResult } from '../../src/shared/types.ts'

const MASTER: CallerContext = { isMaster: true, node: null }
const ANONYMOUS: CallerContext = { isMaster: false, node: null }

const tempDirs: string[] = []
const openDbs: StudioDb[] = []

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const asAgent = (node: AgentNode): CallerContext => ({ isMaster: false, node })

const createHarness = () => {
  const db = new StudioDb(':memory:')
  openDbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const rpc = (method: string, body: Record<string, unknown> = {}, ctx: CallerContext = MASTER) =>
    dispatchRpc(method, body, ctx, { service, broadcast: () => {} })
  return { db, service, rpc }
}

const seedTwoProjects = async () => {
  const h = createHarness()
  const p1 = h.service.createProject({ name: 'Project One', root_dir: makeDir('studio-p1-') })
  const p2 = h.service.createProject({ name: 'Project Two', root_dir: makeDir('studio-p2-') })

  const { task: taskA, root: rootA } = await h.service.createTask({
    project_id: p1.id,
    name: 'Task A',
    preset_id: 'claude',
  })
  const builder = await h.service.recruit({
    task_id: taskA.id,
    parent_id: rootA.id,
    name: 'builder',
    preset_id: 'codex',
    start: false,
  })
  const tester = await h.service.recruit({
    task_id: taskA.id,
    parent_id: rootA.id,
    name: 'tester',
    preset_id: 'codex',
    start: false,
  })
  h.db.updateNode(rootA.id, { status: 'running' })
  h.db.updateNode(builder.id, { status: 'idle' })
  h.db.updateNode(tester.id, { status: 'stopped' })
  h.db.incrementUnread(rootA.id, 2)
  h.db.incrementUnread(builder.id, 3)

  const { task: taskB, root: rootB } = await h.service.createTask({
    project_id: p1.id,
    name: 'Task B',
    preset_id: 'claude',
  })
  const bWorker = await h.service.recruit({
    task_id: taskB.id,
    parent_id: rootB.id,
    name: 'b-worker',
    preset_id: 'codex',
    start: false,
  })
  h.db.updateNode(bWorker.id, { status: 'running' })
  const bCwd = join(p1.root_dir, 'apps', 'web')
  mkdirSync(bCwd, { recursive: true })
  h.db.updateNode(rootB.id, { cwd: bCwd })

  const { task: taskC, root: rootC } = await h.service.createTask({
    project_id: p2.id,
    name: 'Task C',
    preset_id: 'claude',
  })
  h.db.updateNode(rootC.id, { status: 'running' })
  h.db.incrementUnread(rootC.id, 9)

  return { ...h, p1, p2, taskA, rootA, builder, tester, taskB, rootB, bWorker, taskC, rootC }
}

describe('task.list cross-module contract', () => {
  it('scopes agent task.list to the caller project with accurate counts, cwd, and latest report', async () => {
    const s = await seedTwoProjects()

    s.service.handleInteractionChange(s.builder.id, {
      kind: 'permission',
      label: 'Allow file edit?',
      excerpt: 'Edit src/app.ts?',
    })
    s.service.handleInteractionChange(s.tester.id, {
      kind: 'permission',
      label: 'Allow command?',
      excerpt: 'Run pnpm build?',
    })
    await s.rpc(
      'node.escalate',
      { target: s.tester.id, reason: 'Needs user approval' },
      asAgent(s.rootA)
    )
    s.service.handleInteractionChange(s.bWorker.id, {
      kind: 'modal',
      label: 'Choose option',
      excerpt: '1) yes 2) no',
    })

    await s.rpc(
      'report.create',
      { title: 'Earlier report', body: 'Draft in progress' },
      asAgent(s.builder)
    )
    const latestBody = `  First line\n\nSecond line\t${'x'.repeat(220)}  `
    const latest = (await s.rpc(
      'report.create',
      { title: '  Wave 1 done  ', body: latestBody },
      asAgent(s.builder)
    )) as { id: string; created_at: number }
    await s.rpc('report.create', { title: null, body: 'Task B update' }, asAgent(s.rootC))

    const result = (await s.rpc('task.list', {}, asAgent(s.rootA))) as ProjectTaskListResult
    expect(result.project).toEqual({ id: s.p1.id, name: 'Project One', root_dir: s.p1.root_dir })
    expect(result.current_task_id).toBe(s.taskA.id)
    expect(result.tasks.map((t) => t.id)).toEqual([s.taskA.id, s.taskB.id])

    const summaryA = result.tasks[0]!
    const summaryB = result.tasks[1]!
    // 2 seeded on rootA + 3 on builder = 5 (child interactions do not auto-message the parent)
    expect(summaryA).toMatchObject({
      name: 'Task A',
      is_current: true,
      node_count: 3,
      active_count: 2,
      unread_count: 5,
      pending_interaction_count: 2,
      escalated_count: 1,
      cwd: s.rootA.cwd,
    })
    expect(summaryA.latest_report).not.toBeNull()
    expect(summaryA.latest_report?.id).toBe(latest.id)
    expect(summaryA.latest_report?.title).toBe('Wave 1 done')
    expect(summaryA.latest_report?.node_name).toBe('builder')
    const excerpt = summaryA.latest_report?.excerpt ?? ''
    expect(excerpt).not.toMatch(/\s{2,}|\n|\t/)
    expect(excerpt.startsWith('First line Second line ')).toBe(true)
    expect(Array.from(excerpt)).toHaveLength(160)

    expect(summaryB).toMatchObject({
      name: 'Task B',
      is_current: false,
      node_count: 2,
      active_count: 1,
      unread_count: 0,
      pending_interaction_count: 1,
      escalated_count: 0,
      cwd: join(s.p1.root_dir, 'apps', 'web'),
      latest_report: null,
    })

    const masterView = (await s.rpc(
      'task.list',
      { project_id: s.p2.id },
      MASTER
    )) as ProjectTaskListResult
    expect(masterView.project?.id).toBe(s.p2.id)
    expect(masterView.current_task_id).toBeNull()
    expect(masterView.tasks.map((t) => t.id)).toEqual([s.taskC.id])
    const masterTask = masterView.tasks[0]!
    expect(masterTask.is_current).toBe(false)
    expect(masterTask.unread_count).toBe(9)
    expect(masterTask.latest_report?.title).toBe('Task B update')
  })

  it('derives a 60-char fallback title from the excerpt when report title is blank', async () => {
    const s = await seedTwoProjects()
    const body = `  Alpha beta\n${'y'.repeat(90)}  `
    await s.rpc('report.create', { title: '   ', body }, asAgent(s.builder))

    const result = (await s.rpc('task.list', {}, asAgent(s.builder))) as ProjectTaskListResult
    const report = result.tasks[0]?.latest_report
    const expectedExcerpt = `Alpha beta ${'y'.repeat(90)}`
    expect(report?.excerpt).toBe(expectedExcerpt)
    expect(report?.title).toBe(expectedExcerpt.slice(0, 60))
  })

  it('ignores spoofed project_id and task_id in agent task.list requests', async () => {
    const s = await seedTwoProjects()
    for (const body of [
      { project_id: s.p2.id, task_id: s.taskC.id },
      { project_id: 'missing-project', task_id: 'missing-task' },
      { project_id: s.p2.id },
    ]) {
      const result = (await s.rpc('task.list', body, asAgent(s.builder))) as ProjectTaskListResult
      expect(result.project?.id).toBe(s.p1.id)
      expect(result.current_task_id).toBe(s.taskA.id)
      expect(result.tasks.map((t) => t.id)).toEqual([s.taskA.id, s.taskB.id])
    }
    await expect(s.rpc('task.list', { project_id: s.p1.id }, ANONYMOUS)).rejects.toThrow(/master/i)
  })

  it('rejects non-master callers on project.gitInfo and worktree.inspect', async () => {
    const s = await seedTwoProjects()
    for (const ctx of [asAgent(s.rootA), asAgent(s.builder), ANONYMOUS]) {
      await expect(s.rpc('project.gitInfo', { project_id: s.p1.id }, ctx)).rejects.toThrow(
        /desktop\/master permissions/i
      )
      await expect(s.rpc('worktree.inspect', { task_id: s.taskA.id }, ctx)).rejects.toThrow(
        /desktop\/master permissions/i
      )
    }
  })

  it('blocks cross-task node.peek and message.send even when body spoofs task_id', async () => {
    const s = await seedTwoProjects()
    const ctx = asAgent(s.rootA)

    const sameTask = (await s.rpc('node.peek', { target: '@builder' }, ctx)) as Array<{
      node_id: string
    }>
    expect(sameTask.map((n) => n.node_id)).toEqual([s.builder.id])

    for (const target of [s.rootB.id, s.bWorker.id, '@b-worker', s.rootC.id]) {
      await expect(s.rpc('node.peek', { target, task_id: s.taskB.id }, ctx)).rejects.toThrow(
        /Unknown node/i
      )
      await expect(
        s.rpc('message.send', { target, task_id: s.taskC.id, body: 'cross-task probe' }, ctx)
      ).rejects.toThrow(/Unknown node/i)
    }

    expect(s.service.inbox(s.taskB.id, s.bWorker.id)).toEqual([])
    expect(s.service.inbox(s.taskC.id, s.rootC.id)).toEqual([])
  })
})
