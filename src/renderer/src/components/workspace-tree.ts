import type { AgentNode, CommandPreset, Project, Task } from '../../../shared/types.ts'
import { matchesOrgTreeQuery } from './org-tree-filter.ts'

export interface SidebarTask {
  task: Task
  nodes: AgentNode[]
  agentQuery: string
}

export interface TaskGroup {
  project: Project | null
  tasks: SidebarTask[]
}

export const groupName = (project: Project | null) => project?.name ?? '独立任务'

/** Keep the store's order and the real null project id, including empty drop targets. */
export const buildTaskGroups = (
  projects: readonly Project[],
  tasks: readonly Task[],
  nodes: readonly AgentNode[],
  presets: readonly CommandPreset[],
  search: string,
  showDropTargets = false
): TaskGroup[] => {
  const query = search.trim().toLowerCase()
  const groups = new Map<string | null, TaskGroup>([[null, { project: null, tasks: [] }]])
  for (const project of projects) groups.set(project.id, { project, tasks: [] })
  const byTask = new Map<string, AgentNode[]>(tasks.map(({ id }) => [id, []]))
  for (const node of nodes) byTask.get(node.task_id)?.push(node)
  const byPreset = new Map(presets.map((preset) => [preset.id, preset]))
  for (const task of tasks) {
    const group = groups.get(task.project_id)
    if (!group) continue
    const agents = byTask.get(task.id) ?? []
    const agentQuery =
      query && agents.some((node) => matchesOrgTreeQuery(node, byPreset.get(node.preset_id), query))
        ? query
        : ''
    if (
      !agentQuery &&
      !task.name.toLowerCase().includes(query) &&
      !groupName(group.project).toLowerCase().includes(query)
    )
      continue
    group.tasks.push({ task, nodes: agents, agentQuery })
  }
  return [...groups.values()].filter(
    (group) =>
      showDropTargets ||
      group.tasks.length > 0 ||
      groupName(group.project).toLowerCase().includes(query)
  )
}

export const canMoveTask = (
  source: Pick<Task, 'id' | 'project_id'> | null,
  targetId: string | null,
  tasks: readonly Task[],
  projects: readonly Project[]
): source is Pick<Task, 'id' | 'project_id'> =>
  source !== null &&
  source.project_id !== targetId &&
  tasks.some((task) => task.id === source.id && task.project_id === source.project_id) &&
  (targetId === null || projects.some((project) => project.id === targetId))

export type TaskSection = 'pinned' | 'projects' | 'standalone'

export interface PinnedSidebarTask extends SidebarTask {
  project: Project | null
}

export const buildTaskNavigation = (groups: readonly TaskGroup[]) => {
  const pinned: PinnedSidebarTask[] = []
  for (const { project, tasks } of groups) {
    for (const item of tasks) {
      if (item.task.pinned_at != null) pinned.push({ ...item, project })
    }
  }
  pinned.sort((a, b) => Number(b.task.pinned_at) - Number(a.task.pinned_at))
  return {
    pinned,
    projects: groups.filter((group) => group.project !== null),
    standalone: groups.find((group) => group.project === null)?.tasks ?? [],
  }
}
