import type { AgentNode } from '../shared/types.ts'
import type { StudioDb } from './db.ts'
import { discoverUserPath, mergeEnvPath, studioHome } from './paths.ts'

export const createNodeEnvProvider = (
  db: StudioDb,
  shimDir: string,
  userPathPromise: Promise<string>,
  getServerUrl: () => string
) => {
  return async (node: AgentNode): Promise<Record<string, string>> => {
    // Read the latest PATH after boot discovery so forced re-discovery applies to spawns.
    const userPath = await userPathPromise.then(() => discoverUserPath().catch(() => ''))
    const task = db.getTask(node.task_id)
    const project = task?.project_id ? db.getProject(task.project_id) : undefined
    return {
      ...mergeEnvPath({}, [shimDir, userPath]),
      AGENT_STUDIO_URL: getServerUrl(),
      AGENT_STUDIO_TOKEN: db.getNodeAuthToken(node.id) ?? '',
      AGENT_STUDIO_NODE_ID: node.id,
      AGENT_STUDIO_TASK_ID: node.task_id,
      AGENT_STUDIO_PARENT_ID: node.parent_id ?? '',
      AGENT_STUDIO_ROLE: node.role,
      AGENT_STUDIO_NAME: node.name,
      AGENT_STUDIO_HOME: studioHome(),
      AGENT_STUDIO_BRANCH: node.worktree_branch ?? '',
      ...(project ? { AGENT_STUDIO_PROJECT_ID: project.id } : {}),
      ...(project?.directories.length
        ? { AGENT_STUDIO_PROJECT_DIRS: JSON.stringify(project.directories) }
        : {}),
    }
  }
}
