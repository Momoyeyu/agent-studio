import { useMemo } from 'react'
import { ConfirmDialog, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { WorkspaceDialogsState } from '../hooks/useWorkspaceDialogs.ts'
import { RenameDialog } from './Dialogs.tsx'
import { DeleteWorktreeDialog } from './dialogs/DeleteWorktreeDialog.tsx'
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
  currentTaskName,
}: {
  dialogs: WorkspaceDialogsState
  allNodes: AgentNode[]
  currentTaskName: string | null
}) => {
  const toast = useToast()
  const {
    renameProject,
    setRenameProject,
    deleteProject,
    setDeleteProject,
    renameTaskId,
    setRenameTaskId,
    deleteTaskId,
    setDeleteTaskId,
  } = dialogs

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
        <ConfirmDialog
          title={`删除项目 ${deleteProject.name}`}
          description="将停止该项目下所有任务的 Agent 并移除记录，不会删除磁盘上的项目目录。"
          confirmLabel="删除"
          cancelLabel="取消"
          onClose={() => setDeleteProject(null)}
          onConfirm={async () => {
            await api.deleteProject(deleteProject.id)
            toast.success(`已删除项目 ${deleteProject.name}`)
          }}
        />
      )}
      {renameTaskId && currentTaskName && (
        <RenameDialog
          title="重命名任务"
          initial={currentTaskName}
          onClose={() => setRenameTaskId(null)}
          onSubmit={async (name) => {
            await api.renameTask(renameTaskId, name)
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
