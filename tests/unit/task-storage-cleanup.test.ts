import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { TaskRemoval } from '../../src/kernel/service-task-removal.ts'
import { cleanupStudioTaskDirs } from '../../src/kernel/task-storage-cleanup.ts'
import type { AgentNode, Task } from '../../src/shared/types.ts'

const tempDirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const writeFile = (path: string, content = 'x') => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

const seedTask = (db: StudioDb, projectId: string | null, taskId: string, storageDir: string) => {
  const node: AgentNode = {
    id: `n-${taskId}`,
    task_id: taskId,
    parent_id: null,
    role: 'leader',
    name: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: null,
    mode: 'default',
    startup_command: null,
    cwd: storageDir,
    status: 'stopped',
    session_id: null,
    last_active_at: 1000,
    exit_code: null,
    sort_order: 0,
    unread_count: 0,
    created_at: 1000,
    updated_at: 1000,
  }
  const task: Task = {
    id: taskId,
    project_id: projectId,
    storage_dir: storageDir,
    name: taskId,
    root_node_id: node.id,
    created_at: 1000,
    updated_at: 1000,
  }
  db.insertTaskWithRoot(task, node, 'token')
  return task
}

const makeRemoval = (db: StudioDb) =>
  new TaskRemoval(
    db,
    { tasks: () => {}, nodes: () => {}, projects: () => {} },
    async () => {},
    () => {}
  )

describe('cleanupStudioTaskDirs', () => {
  it('removes logs/, clipboard/, handoffs/ and leaves worktrees/ and unknown siblings intact', () => {
    const base = makeTempDir('studio-task-clean-')
    const storageDir = join(base, 't-clean')
    writeFile(join(storageDir, 'logs', 'n-1.log'))
    writeFile(join(storageDir, 'clipboard', 'img.png'))
    writeFile(join(storageDir, 'handoffs', 'h-1.md'))
    writeFile(join(storageDir, 'worktrees', 'wt-1', 'file.txt'))
    writeFile(join(storageDir, 'workspace', 'keep.txt'))
    writeFile(join(storageDir, 'qa-v080', 'scratch.txt'))
    writeFile(join(storageDir, 'dist-0.9.1', 'app.dmg'))
    writeFile(join(storageDir, 'recovered-sessions', 's.jsonl'))
    writeFile(join(storageDir, 'manifest.json'), '{}')

    cleanupStudioTaskDirs({ id: 't-clean', storage_dir: storageDir })

    expect(existsSync(join(storageDir, 'logs'))).toBe(false)
    expect(existsSync(join(storageDir, 'clipboard'))).toBe(false)
    expect(existsSync(join(storageDir, 'handoffs'))).toBe(false)
    expect(existsSync(join(storageDir, 'worktrees', 'wt-1', 'file.txt'))).toBe(true)
    expect(existsSync(join(storageDir, 'workspace', 'keep.txt'))).toBe(true)
    expect(existsSync(join(storageDir, 'qa-v080', 'scratch.txt'))).toBe(true)
    expect(existsSync(join(storageDir, 'dist-0.9.1', 'app.dmg'))).toBe(true)
    expect(existsSync(join(storageDir, 'recovered-sessions', 's.jsonl'))).toBe(true)
    expect(existsSync(join(storageDir, 'manifest.json'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'refuses to follow a Studio-owned dir symlinked outside the task root',
    () => {
      const base = makeTempDir('studio-task-clean-')
      const outside = join(base, 'outside')
      writeFile(join(outside, 'precious.txt'), 'keep')
      const storageDir = join(base, 't-link')
      mkdirSync(storageDir, { recursive: true })
      symlinkSync(outside, join(storageDir, 'logs'), 'dir')
      writeFile(join(storageDir, 'clipboard', 'img.png'))

      cleanupStudioTaskDirs({ id: 't-link', storage_dir: storageDir })

      expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('keep')
      expect(lstatSync(join(storageDir, 'logs')).isSymbolicLink()).toBe(true)
      expect(existsSync(join(storageDir, 'clipboard'))).toBe(false)
    }
  )

  it.skipIf(process.platform === 'win32')(
    'unlinks symlinks nested inside logs/ without touching their targets',
    () => {
      const base = makeTempDir('studio-task-clean-')
      const outside = join(base, 'outside')
      writeFile(join(outside, 'precious.txt'), 'keep')
      const storageDir = join(base, 't-nested')
      mkdirSync(join(storageDir, 'logs'), { recursive: true })
      symlinkSync(outside, join(storageDir, 'logs', 'escape'), 'dir')

      cleanupStudioTaskDirs({ id: 't-nested', storage_dir: storageDir })

      expect(existsSync(join(storageDir, 'logs'))).toBe(false)
      expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('keep')
    }
  )

  it.skipIf(process.platform === 'win32')('refuses a symlinked task storage root', () => {
    const base = makeTempDir('studio-task-clean-')
    const real = join(base, 'elsewhere', 't-rootlink')
    writeFile(join(real, 'logs', 'n-1.log'))
    const link = join(base, 't-rootlink')
    symlinkSync(real, link, 'dir')

    cleanupStudioTaskDirs({ id: 't-rootlink', storage_dir: link })

    expect(existsSync(join(real, 'logs', 'n-1.log'))).toBe(true)
  })

  it('refuses a storage_dir whose leaf is not the task id', () => {
    const base = makeTempDir('studio-task-clean-')
    writeFile(join(base, 'logs', 'n-1.log'))

    cleanupStudioTaskDirs({ id: 't-mismatch', storage_dir: base })

    expect(existsSync(join(base, 'logs', 'n-1.log'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('refuses to delete when running as uid 0', () => {
    const base = makeTempDir('studio-task-clean-')
    const storageDir = join(base, 't-root')
    writeFile(join(storageDir, 'logs', 'n-1.log'))
    vi.spyOn(process, 'getuid').mockReturnValue(0)

    cleanupStudioTaskDirs({ id: 't-root', storage_dir: storageDir })

    expect(existsSync(join(storageDir, 'logs', 'n-1.log'))).toBe(true)
  })
})

describe('TaskRemoval storage cleanup', () => {
  it('removes Studio-owned dirs on deleteTask while leaving worktrees/ and scratch dirs', async () => {
    const base = makeTempDir('studio-task-clean-')
    const db = new StudioDb(':memory:')
    const project = db.createProject({ name: 'p', root_dir: base })
    const storageDir = join(base, 't-del')
    const task = seedTask(db, project.id, 't-del', storageDir)
    writeFile(join(storageDir, 'logs', 'n-t-del.log'))
    writeFile(join(storageDir, 'clipboard', 'img.png'))
    writeFile(join(storageDir, 'handoffs', 'h.md'))
    writeFile(join(storageDir, 'worktrees', 'wt', 'f.txt'))
    writeFile(join(storageDir, 'qa-v080', 'scratch.txt'))

    await makeRemoval(db).deleteTask(task, false)

    expect(existsSync(join(storageDir, 'logs'))).toBe(false)
    expect(existsSync(join(storageDir, 'clipboard'))).toBe(false)
    expect(existsSync(join(storageDir, 'handoffs'))).toBe(false)
    expect(existsSync(join(storageDir, 'worktrees', 'wt', 'f.txt'))).toBe(true)
    expect(existsSync(join(storageDir, 'qa-v080', 'scratch.txt'))).toBe(true)
  })

  it('removes Studio-owned dirs for every task on deleteProject(deleteTasks=true) only', async () => {
    const base = makeTempDir('studio-task-clean-')
    const db = new StudioDb(':memory:')
    const p1 = db.createProject({ name: 'p1', root_dir: base })
    const p2 = db.createProject({ name: 'p2', root_dir: base })
    const dir1 = join(base, 't-p1')
    const dir2 = join(base, 't-p2')
    seedTask(db, p1.id, 't-p1', dir1)
    seedTask(db, p2.id, 't-p2', dir2)
    writeFile(join(dir1, 'logs', 'a.log'))
    writeFile(join(dir1, 'worktrees', 'wt', 'f.txt'))
    writeFile(join(dir2, 'logs', 'b.log'))

    const removal = makeRemoval(db)
    await removal.deleteProject(p2.id, false)
    expect(existsSync(join(dir2, 'logs', 'b.log'))).toBe(true)

    await removal.deleteProject(p1.id, true)
    expect(existsSync(join(dir1, 'logs'))).toBe(false)
    expect(existsSync(join(dir1, 'worktrees', 'wt', 'f.txt'))).toBe(true)
  })
})
