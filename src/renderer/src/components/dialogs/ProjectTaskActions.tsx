import { useState } from 'react'
import { ConfirmDialog, Select, Switch } from '@/ui'
import type { Project, Task } from '../../../../shared/types.ts'
import { api } from '../../api.ts'

export const ProjectDeleteDialog = ({
  project,
  taskCount,
  onClose,
  onDeleted,
}: {
  project: Project
  taskCount: number
  onClose: () => void
  onDeleted: () => void
}) => {
  const [deleteTasks, setDeleteTasks] = useState(false)
  return (
    <ConfirmDialog
      title={`删除项目 ${project.name}`}
      description={
        deleteTasks
          ? '同时停止并删除项目下的任务与 Agent。'
          : `仅删除项目，保留 ${taskCount} 个任务为独立任务。运行中的 Agent 保持运行。`
      }
      confirmLabel="删除"
      cancelLabel="取消"
      onClose={onClose}
      onConfirm={async () => {
        await api.deleteProject(project.id, deleteTasks)
        onDeleted()
      }}
    >
      {taskCount > 0 && (
        <Switch
          label={`同时删除该项目下的 ${taskCount} 个任务`}
          checked={deleteTasks}
          onCheckedChange={setDeleteTasks}
        />
      )}
    </ConfirmDialog>
  )
}

export const MoveTaskDialog = ({
  task,
  projects,
  onClose,
  onMoved,
}: {
  task: Task
  projects: Project[]
  onClose: () => void
  onMoved: (task: Task) => void
}) => {
  const [projectId, setProjectId] = useState(task.project_id)
  return (
    <ConfirmDialog
      title={`移动任务 · ${task.name}`}
      description="仅变更任务归属，已有 Agent 的目录、会话和工作区保持不变。"
      confirmLabel="移动"
      cancelLabel="取消"
      danger={false}
      onClose={onClose}
      onConfirm={async () => {
        if (task.project_id !== projectId)
          onMoved(await api.moveTask({ id: task.id, project_id: projectId }))
      }}
    >
      <Select
        aria-label="目标项目"
        value={projectId ?? ''}
        onChange={(e) => setProjectId(e.target.value || null)}
      >
        <option value="">
          移出项目（设为独立任务）{task.project_id === null ? ' · 当前归属' : ''}
        </option>
        {projects.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
            {task.project_id === id ? ' · 当前归属' : ''}
          </option>
        ))}
      </Select>
    </ConfirmDialog>
  )
}
