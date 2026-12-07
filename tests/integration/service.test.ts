import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createHarness = (startNodes = false) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-proj-'))
  tempDirs.push(rootDir)
  const db = new StudioDb(':memory:')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  if (!startNodes) {
    pty.start = async () => {}
  }
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  return { rootDir, db, pty, service }
}

describe('StudioService hierarchy & workspace isolation', () => {
  it('isolates multiple tasks in one directory and keeps git status clean', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const t1 = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })
      const t2 = await service.createTask({
        project_id: project.id,
        name: 'refactor',
        preset_id: 'claude',
      })
      expect(t1.task.id).not.toBe(t2.task.id)
      expect(existsSync(join(rootDir, '.agent-studio', 'tasks', t1.task.id, 'logs'))).toBe(true)
      expect(existsSync(join(rootDir, '.agent-studio', 'tasks', t2.task.id, 'logs'))).toBe(true)
      expect(readFileSync(join(rootDir, '.agent-studio', '.gitignore'), 'utf8')).toBe('*\n')
      expect(t1.root.role).toBe('leader')
    } finally {
      db.close()
    }
  })

  it('defaults root leader name to "leader" when omitted or blank and respects explicit names', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const omitted = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'claude',
      })
      expect(omitted.root.name).toBe('leader')

      const blank = await service.createTask({
        project_id: project.id,
        name: 'refactor',
        root_name: '   ',
        preset_id: 'codex',
      })
      expect(blank.root.name).toBe('leader')

      const named = await service.createTask({
        project_id: project.id,
        name: 'review',
        root_name: 'architect',
        preset_id: 'claude',
      })
      expect(named.root.name).toBe('architect')
    } finally {
      db.close()
    }
  })

  it('builds multi-level subtrees via --parent and auto-promotes leaders', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })

      const leader3d = await service.recruit(
        { task_id: task.id, name: '3d', role: 'leader', preset_id: 'codex' },
        root.id
      )
      const worker3d = await service.recruit(
        { task_id: task.id, parent_id: '@3d', name: '3d-worker', preset_id: 'codex' },
        root.id
      )
      const pm = await service.recruit(
        { task_id: task.id, parent_id: worker3d.id, name: 'pm', preset_id: 'claude' },
        root.id
      )

      expect(worker3d.parent_id).toBe(leader3d.id)
      expect(db.getNode(worker3d.id)?.role).toBe('leader')
      expect(pm.parent_id).toBe(worker3d.id)

      expect(service.resolveNode(task.id, `@${worker3d.id}`, root.id).id).toBe(worker3d.id)
      expect(service.resolveNode(task.id, 'parent', pm.id).id).toBe(worker3d.id)
      expect(service.resolveTargets(task.id, 'children', leader3d.id).map((n) => n.id)).toEqual([
        worker3d.id,
      ])

      await expect(service.deleteNode(task.id, '3d', { callerId: root.id })).rejects.toThrow(
        /child nodes/
      )

      const deleted = await service.deleteNode(task.id, '@3d', {
        recursive: true,
        callerId: root.id,
      })
      expect(deleted.deleted_ids).toHaveLength(3)
      expect(service.db.listNodes(task.id)).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('cascades task and project deletion across multi-level trees without FK errors', async () => {
    const { rootDir, db, service } = createHarness()
    try {
      const project = service.createProject({ name: 'demo', root_dir: rootDir })
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'artifact',
        preset_id: 'codex',
      })
      const a = await service.recruit({ task_id: task.id, name: 'a', preset_id: 'codex' }, root.id)
      await service.recruit(
        { task_id: task.id, parent_id: a.id, name: 'b', preset_id: 'codex' },
        root.id
      )
      await service.deleteTask(task.id)
      expect(db.listNodes(task.id)).toHaveLength(0)

      const t2 = await service.createTask({
        project_id: project.id,
        name: 'second',
        preset_id: 'codex',
      })
      await service.recruit({ task_id: t2.task.id, name: 'x', preset_id: 'codex' }, t2.root.id)
      await service.deleteProject(project.id)
      expect(db.listProjects()).toHaveLength(0)
      expect(db.listTasks()).toHaveLength(0)
    } finally {
      db.close()
    }
  })
})
