import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import {
  MAX_USER_REPORT_BODY_BYTES,
  MAX_USER_REPORT_TITLE_LENGTH,
  StudioService,
} from '../../src/kernel/service.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createHarness = (dbPath = ':memory:') => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-reports-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(dbPath)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  pty.start = async () => {}
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  return { rootDir, db, service }
}

describe('User reports persistence & contracts', () => {
  it('persists reports across DB reopen with node metadata and chronological order', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'studio-reports-db-'))
    tempDirs.push(dbDir)
    const dbFile = join(dbDir, 'studio.db')
    const first = createHarness(dbFile)
    try {
      const project = first.service.createProject({ name: 'demo', root_dir: first.rootDir })
      const { task, root } = await first.service.createTask({
        project_id: project.id,
        name: 'ship',
        preset_id: 'claude',
      })
      const worker = await first.service.recruit({
        task_id: task.id,
        parent_id: root.id,
        name: 'api-worker',
        preset_id: 'codex',
        start: false,
      })
      first.db.updateNode(worker.id, { emoji: '🛠️' })

      const r1 = first.service.createUserReport({
        node_id: root.id,
        title: '  Kickoff  ',
        body: '  ## Plan\n\n- Ship reports panel  ',
      })
      const r2 = first.service.createUserReport({
        node_id: worker.id,
        title: null,
        body: 'Worker milestone complete',
      })

      expect(r1.task_id).toBe(task.id)
      expect(r1.node_id).toBe(root.id)
      expect(r1.node_name).toBe('worker')
      expect(r1.node_role).toBe('leader')
      expect(r1.title).toBe('Kickoff')
      expect(r1.body).toBe('## Plan\n\n- Ship reports panel')
      expect(r2.preset_id).toBe('codex')
      expect(r2.emoji).toBe('🛠️')
      expect(r2.node_role).toBe('worker')
      expect(r2.title).toBeNull()
      expect(first.service.listUserReports(task.id)).toEqual({
        items: [r1, r2],
        lastReadAt: null,
      })
    } finally {
      first.db.close()
    }

    const reopened = createHarness(dbFile)
    try {
      const tasks = reopened.db.listTasks()
      const task = tasks[0]
      expect(task).toBeDefined()
      const listed = reopened.service.listUserReports(task?.id ?? '')
      expect(listed.items).toHaveLength(2)
      expect(listed.items.map((item) => item.title)).toEqual(['Kickoff', null])
      expect(listed.items[1]?.emoji).toBe('🛠️')
      expect(listed.lastReadAt).toBeNull()
    } finally {
      reopened.db.close()
    }
  })

  it('keeps reports when a node is deleted, but cascades on task and project deletion', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const t1 = await service.createTask({
        project_id: project.id,
        name: 't1',
        preset_id: 'claude',
      })
      const t2 = await service.createTask({
        project_id: project.id,
        name: 't2',
        preset_id: 'claude',
      })
      const worker = await service.recruit({
        task_id: t1.task.id,
        parent_id: t1.root.id,
        name: 'temp-worker',
        preset_id: 'claude',
        start: false,
      })

      const kept = service.createUserReport({ node_id: worker.id, body: 'Key finding from worker' })
      service.createUserReport({ node_id: t2.root.id, body: 'Other task report' })
      service.markReportsRead(t1.task.id)
      service.markReportsRead(t2.task.id)

      await service.deleteNode(t1.task.id, worker.id)
      expect(service.listUserReports(t1.task.id).items.map((r) => r.id)).toEqual([kept.id])

      await service.deleteTask(t1.task.id)
      expect(() => service.listUserReports(t1.task.id)).toThrow(/Task not found/)
      expect(db.listUserReports(t1.task.id)).toEqual([])
      expect(db.getReportsLastReadAt(t1.task.id)).toBeNull()
      expect(
        db.db
          .prepare('SELECT COUNT(*) AS n FROM report_read_states WHERE task_id = ?')
          .get(t1.task.id)
      ).toEqual({ n: 0 })
      expect(service.listUserReports(t2.task.id).items).toHaveLength(1)

      await service.deleteProject(project.id, true)
      expect(db.db.prepare('SELECT COUNT(*) AS n FROM reports').get()).toEqual({ n: 0 })
      expect(db.db.prepare('SELECT COUNT(*) AS n FROM report_read_states').get()).toEqual({ n: 0 })
    } finally {
      db.close()
    }
  })

  it('enforces empty-body rejection and a 64KB UTF-8 body boundary', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { root } = await service.createTask({
        project_id: project.id,
        name: 'limits',
        preset_id: 'claude',
      })

      expect(() => service.createUserReport({ node_id: root.id, body: '   \n  ' })).toThrow(
        /Report body is required/
      )

      const exact = 'a'.repeat(MAX_USER_REPORT_BODY_BYTES)
      const accepted = service.createUserReport({ node_id: root.id, body: exact })
      expect(Buffer.byteLength(accepted.body, 'utf8')).toBe(MAX_USER_REPORT_BODY_BYTES)

      expect(() => service.createUserReport({ node_id: root.id, body: `${exact}b` })).toThrow(
        /too large/
      )

      const multiByteExact = `${'界'.repeat(Math.floor(MAX_USER_REPORT_BODY_BYTES / 3))}a`
      expect(Buffer.byteLength(multiByteExact, 'utf8')).toBe(MAX_USER_REPORT_BODY_BYTES)
      expect(() =>
        service.createUserReport({ node_id: root.id, body: `${multiByteExact}界` })
      ).toThrow(/too large/)

      const longTitle = `  ${'题'.repeat(MAX_USER_REPORT_TITLE_LENGTH + 50)}  `
      const titled = service.createUserReport({
        node_id: root.id,
        title: longTitle,
        body: 'Short body',
      })
      expect(Array.from(titled.title ?? '')).toHaveLength(MAX_USER_REPORT_TITLE_LENGTH)
    } finally {
      db.close()
    }
  })

  it('tracks per-task lastReadAt monotonically and deletes individual reports', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const t1 = await service.createTask({
        project_id: project.id,
        name: 't1',
        preset_id: 'claude',
      })
      const t2 = await service.createTask({
        project_id: project.id,
        name: 't2',
        preset_id: 'claude',
      })

      const r1 = service.createUserReport({ node_id: t1.root.id, body: 'First' })
      const r2 = service.createUserReport({ node_id: t1.root.id, body: 'Second' })

      const ctx = { isMaster: true, node: null }
      const eventTaskIds: string[] = []
      const markRead = (body: Record<string, unknown>) =>
        dispatchRpc('report.markRead', { taskId: t1.task.id, ...body }, ctx, {
          service,
          broadcast: (event) => {
            if (event.type === 'reports') eventTaskIds.push(event.task_id)
          },
        })
      const boundary = r1.created_at - 1
      await markRead({ readAt: boundary })
      expect(service.listUserReports(t1.task.id).lastReadAt).toBe(boundary)
      await markRead({ readAt: boundary - 1 })
      expect(service.listUserReports(t1.task.id).lastReadAt).toBe(boundary)
      for (const invalid of [0, -1, 1.5, null, '200', Number.NaN, Infinity]) {
        await expect(markRead({ readAt: invalid })).rejects.toThrow(/positive integer/)
      }
      expect(eventTaskIds).toEqual([t1.task.id, t1.task.id])
      await markRead({})
      const readAt = service.listUserReports(t1.task.id).lastReadAt
      expect(typeof readAt).toBe('number')
      expect(readAt ?? 0).toBeGreaterThanOrEqual(r2.created_at)
      expect(service.listUserReports(t2.task.id).lastReadAt).toBeNull()

      db.markReportsRead(t1.task.id, (readAt ?? 0) - 10_000)
      expect(service.listUserReports(t1.task.id).lastReadAt).toBe(readAt)

      expect(service.deleteUserReport(r1.id)?.id).toBe(r1.id)
      expect(service.deleteUserReport('missing-id')).toBeNull()
      expect(service.listUserReports(t1.task.id).items.map((r) => r.id)).toEqual([r2.id])
      expect(() => service.listUserReports('missing-task')).toThrow(/Task not found/)
    } finally {
      db.close()
    }
  })

  it('snapshots node_role at report time and migrates legacy reports tables without node_role', async () => {
    const dbDir = mkdtempSync(join(tmpdir(), 'studio-reports-migrate-'))
    tempDirs.push(dbDir)
    const dbFile = join(dbDir, 'studio.db')
    const first = createHarness(dbFile)
    let taskId = ''
    try {
      const project = first.service.createProject({ name: 'demo', root_dir: first.rootDir })
      const { task, root } = await first.service.createTask({
        project_id: project.id,
        name: 'roles',
        preset_id: 'claude',
      })
      taskId = task.id
      const subLeader = await first.service.recruit({
        task_id: task.id,
        parent_id: root.id,
        name: 'sub-lead',
        preset_id: 'claude',
        start: false,
      })
      const subLeadChild = await first.service.recruit({
        task_id: task.id,
        parent_id: subLeader.id,
        name: 'sub-lead-worker',
        preset_id: 'claude',
        start: false,
      })
      const worker = await first.service.recruit({
        task_id: task.id,
        parent_id: root.id,
        name: 'leaf-worker',
        preset_id: 'claude',
        start: false,
      })

      first.service.createUserReport({ node_id: root.id, body: 'Root report' })
      first.service.createUserReport({ node_id: subLeader.id, body: 'Sub-leader report' })
      first.service.createUserReport({ node_id: worker.id, body: 'Worker report' })

      expect(first.service.listUserReports(task.id).items.map((r) => r.node_role)).toEqual([
        'leader',
        'leader',
        'worker',
      ])

      first.service.moveNode(task.id, subLeadChild.id, root.id)
      await first.service.deleteNode(task.id, subLeader.id)
      expect(first.service.listUserReports(task.id).items.map((r) => r.node_role)).toEqual([
        'leader',
        'leader',
        'worker',
      ])

      first.db.db.exec('ALTER TABLE reports DROP COLUMN node_role')
    } finally {
      first.db.close()
    }

    const migrated = createHarness(dbFile)
    try {
      const items = migrated.service.listUserReports(taskId).items
      expect(items.map((r) => [r.node_name, r.node_role])).toEqual([
        ['worker', 'leader'],
        ['sub-lead', 'worker'],
        ['leaf-worker', 'worker'],
      ])
      const cols = migrated.db.db.prepare('PRAGMA table_info(reports)').all() as Array<{
        name: string
        dflt_value: string | null
        notnull: number
      }>
      expect(cols.find((c) => c.name === 'node_role')).toMatchObject({
        notnull: 1,
        dflt_value: "'worker'",
      })
    } finally {
      migrated.db.close()
    }
  })

  it('normalizes title whitespace/newlines into single spaces before truncating to 200 code points', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { root } = await service.createTask({
        project_id: project.id,
        name: 'titles',
        preset_id: 'claude',
      })

      const messy = service.createUserReport({
        node_id: root.id,
        title: '  Release\n\nv0.4.3 \t ready\r\nfor   review  ',
        body: 'Body',
      })
      expect(messy.title).toBe('Release v0.4.3 ready for review')

      const blank = service.createUserReport({
        node_id: root.id,
        title: ' \n\t\r\n ',
        body: 'Body',
      })
      expect(blank.title).toBeNull()

      const emojiTitle = `${'🚀'.repeat(195)}\n\n${'尾'.repeat(20)}`
      const truncated = service.createUserReport({
        node_id: root.id,
        title: emojiTitle,
        body: 'Body',
      })
      const codePoints = Array.from(truncated.title ?? '')
      expect(codePoints).toHaveLength(MAX_USER_REPORT_TITLE_LENGTH)
      expect(truncated.title).toBe(`${'🚀'.repeat(195)} 尾尾尾尾`)
    } finally {
      db.close()
    }
  })

  it('rejects combining --user and --to in studio report with exit code 1', async () => {
    const cliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')
    const runReport = (args: string[]) =>
      new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
        const child = execFile(process.execPath, [cliPath, 'report', ...args], {
          env: {
            ...process.env,
            AGENT_STUDIO_URL: 'http://127.0.0.1:1',
            AGENT_STUDIO_TOKEN: 'unused-token',
          },
          timeout: 8000,
        })
        let stderr = ''
        child.stderr?.on('data', (chunk) => {
          stderr += String(chunk)
        })
        child.stdin?.end()
        child.once('close', (code) => resolveRun({ code, stderr }))
      })

    for (const args of [
      ['--user', '--to', '@boss', 'hello'],
      ['--user', '--to=parent', 'hello'],
    ]) {
      const result = await runReport(args)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('Cannot combine --user and --to')
      expect(result.stderr).toContain('Reports panel')
    }
  })
})
