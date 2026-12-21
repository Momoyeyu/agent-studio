import { useMemo } from 'react'
import { ConfirmDialog, useToast } from '@/ui'
import type { AgentNode, Project, Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import { RenameDialog } from './Dialogs.tsx'
import { DeleteWorktreeDialog } from './dialogs/DeleteWorktreeDialog.tsx'
import { ProjectDialog } from './dialogs/ProjectDialog.tsx'
import { MoveTaskDialog, ProjectDeleteDialog } from './dialogs/ProjectTaskActions.tsx'
import { getManagedWorktreeNodes } from './worktree-ui.ts'

const TaskDeleteDialog = ({
  taskId,
  allNodes,
  onClose,
}: {
  taskId: string
  allNodes: AgentNode[]
  onClose: () => void
}) => {
  const toast = useToast()
  const managedNodes = useMemo(
    () => getManagedWorktreeNodes(allNodes.filter((node) => node.task_id === taskId)),
    [allNodes, taskId]
  )
  if (managedNodes.length === 0) {
    return (
      <ConfirmDialog
        title="删除任务"
        description="将停止该任务组织树中的所有 Agent 并移除记录。"
        confirmLabel="删除"
        cancelLabel="取消"
        onClose={onClose}
        onConfirm={async () => {
          await api.deleteTask(taskId)
          toast.success('已删除任务')
        }}
      />
    )
  }
  return (
    <DeleteWorktreeDialog
      title="删除任务"
      description="将停止该任务组织树中的所有 Agent 并移除记录。任务中有 Agent 使用独立 Git Worktree。"
      taskId={taskId}
      managedNodes={managedNodes}
      onClose={onClose}
      onConfirm={async (cleanupWorktrees) => {
        await api.deleteTask(taskId, cleanupWorktrees)
        toast.success('已删除任务')
      }}
    />
  )
}

export const ProjectTaskDialogs = ({
  dialogs,
  allNodes,
  projects,
  allTasks,
  onTaskMoved,
}: {
  dialogs: WorkspaceDialogsState
  allNodes: AgentNode[]
  projects: Project[]
  allTasks: Task[]
  onTaskMoved: (task: Task) => void
}) => {
  const toast = useToast()
  const {
    renameProject,
    editProject,
    setEditProject,
    setRenameProject,
    deleteProject,
    setDeleteProject,
    renameTaskId,
    setRenameTaskId,
    deleteTaskId,
    setDeleteTaskId,
    moveTaskId,
    setMoveTaskId,
  } = dialogs
  const renameTask = allTasks.find(({ id }) => id === renameTaskId)
  const moveTask = allTasks.find(({ id }) => id === moveTaskId)

  return (
    <>
      {renameProject && (
        <RenameDialog
          title="重命名项目"
          initial={renameProject.name}
          onClose={() => setRenameProject(null)}
          onSubmit={async (name) => {
            await api.renameProject(renameProject.id, name)
          }}
        />
      )}
      {deleteProject && (
        <ProjectDeleteDialog
          project={deleteProject}
          taskCount={allTasks.filter((task) => task.project_id === deleteProject.id).length}
          onClose={() => setDeleteProject(null)}
          onDeleted={() => toast.success(`已删除项目 ${deleteProject.name}`)}
        />
      )}
      {editProject && (
        <ProjectDialog
          key={editProject.id}
          open
          project={editProject}
          onOpenChange={(open) => !open && setEditProject(null)}
        />
      )}
      {moveTask && (
        <MoveTaskDialog
          key={moveTask.id}
          projects={projects}
          task={moveTask}
          onMoved={onTaskMoved}
          onClose={() => setMoveTaskId(null)}
        />
      )}
      {renameTask && (
        <RenameDialog
          title="重命名任务"
          initial={renameTask.name}
          onClose={() => setRenameTaskId(null)}
          onSubmit={async (name) => {
            await api.renameTask(renameTask.id, name)
          }}
        />
      )}
      {deleteTaskId && (
        <TaskDeleteDialog
          taskId={deleteTaskId}
          allNodes={allNodes}
          onClose={() => setDeleteTaskId(null)}
        />
      )}
    </>
  )
}
