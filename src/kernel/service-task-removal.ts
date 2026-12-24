import type { AgentNode, Task } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { cleanupStudioTaskDirs } from './task-storage-cleanup.ts'
import { cleanupManagedWorktrees } from './worktree-lifecycle.ts'

interface RemovalEvents {
  tasks: (projectId: string | null) => void
  nodes: (taskId: string, nodes?: AgentNode[] | null) => void
  projects: () => void
}

export class TaskRemoval {
  private readonly deletingProjects = new Set<string>()
  private readonly deletingTasks = new Set<string>()

  constructor(
    private readonly db: StudioDb,
    private readonly emit: RemovalEvents,
    private readonly stopRemovedNode: (nodeId: string) => Promise<void>,
    private readonly syncManifest: (task: Task) => void
  ) {}

  assertProjectWritable(projectId: string | null): void {
    if (projectId !== null && this.deletingProjects.has(projectId)) {
      throw new Error('Project is being deleted')
    }
  }

  assertTaskWritable(task: Task): void {
    if (this.deletingTasks.has(task.id)) throw new Error('Task is being deleted')
    this.assertProjectWritable(task.project_id)
  }

  async deleteProject(id: string, deleteTasks: boolean): Promise<void> {
    this.assertProjectWritable(id)
    const tasks = this.db.listTasks(id)
    if (tasks.some((task) => this.deletingTasks.has(task.id))) {
      throw new Error('A task in this project is being deleted')
    }
    if (deleteTasks) {
      this.deletingProjects.add(id)
      try {
        for (const task of tasks) {
          for (const node of this.db.listNodes(task.id)) await this.stopRemovedNode(node.id)
        }
        this.db.deleteProject(id, true)
        for (const task of tasks) cleanupStudioTaskDirs(task)
      } finally {
        this.deletingProjects.delete(id)
      }
      this.emit.tasks(id)
      for (const task of tasks) this.emit.nodes(task.id, [])
    } else {
      this.db.deleteProject(id)
      for (const task of tasks) this.syncManifest(task)
      this.emit.tasks(null)
      this.emit.tasks(id)
    }
    this.emit.projects()
  }

  async deleteTask(task: Task, cleanupWorktrees: boolean): Promise<void> {
    this.assertTaskWritable(task)
    this.deletingTasks.add(task.id)
    try {
      const nodes = this.db.listNodes(task.id)
      for (const node of nodes) await this.stopRemovedNode(node.id)
      this.db.deleteTask(task.id)
      cleanupStudioTaskDirs(task)
      if (cleanupWorktrees) cleanupManagedWorktrees(nodes)
      this.emit.tasks(task.project_id)
      this.emit.nodes(task.id, [])
    } finally {
      this.deletingTasks.delete(task.id)
    }
  }
}
