export interface Project {
  id: string
  name: string
  /** Ordered, normalized directories. The first directory is the default workspace. */
  directories: string[]
  /** Compatibility field equal to directories[0] ?? ''. */
  root_dir: string
  emoji: string | null
  created_at: number
  updated_at: number
}

export interface Task {
  id: string
  project_id: string | null
  storage_dir?: string | null
  name: string
  root_node_id: string
  /** A nullable pin timestamp. Older snapshots may omit it. */
  pinned_at?: number | null
  /** Null or omitted for active tasks. */
  archived_at?: number | null
  created_at: number
  updated_at: number
}

export type ArchivedTask = Task & { archived_at: number }

export const isTaskArchived = (task: Task): task is ArchivedTask => task.archived_at != null

export interface CreateProjectInput {
  name: string
  directories?: string[]
  root_dir?: string
  emoji?: string | null
}

export interface UpdateProjectInput {
  id: string
  name?: string
  directories?: string[]
  emoji?: string | null
}

export const TASK_ARCHIVE_CHANGED_CODE = 'task_archive_changed'

export interface SetTaskArchivedInput {
  id: string
  archived: boolean
  /** An optional archive identity for undoing a specific archive. */
  expected_archived_at?: number
}

export interface SetTaskPinnedInput {
  id: string
  pinned: boolean
}

export interface MoveTaskInput {
  id: string
  project_id: string | null
}
