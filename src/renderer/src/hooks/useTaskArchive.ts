import { useCallback, useRef } from 'react'
import { formatErrorMessage, type ToastApi } from '@/ui'
import { isTaskArchived, TASK_ARCHIVE_CHANGED_CODE } from '../../../shared/project-task-types.ts'
import type { Task } from '../../../shared/types.ts'
import { api } from '../api.ts'

export const useTaskArchive = (
  toast: ToastApi,
  updateTask: (task: Task) => void,
  openArchivedTask: (id: string) => void
) => {
  const pending = useRef(new Set<string>())
  // The Settings form may become dirty while an archive toast is visible.
  const openArchive = useRef(openArchivedTask)
  openArchive.current = openArchivedTask

  return useCallback(
    async function setTaskArchived(
      id: string,
      archived: boolean,
      expectedArchivedAt?: number
    ): Promise<boolean> {
      if (pending.current.has(id)) return false
      pending.current.add(id)
      const replaceKey = `archive:${id}`
      try {
        const task = await api.setTaskArchived({
          id,
          archived,
          expected_archived_at: expectedArchivedAt,
        })
        updateTask(task)
        if (isTaskArchived(task)) {
          toast.success(`已归档「${task.name}」`, {
            replaceKey,
            duration: 10000,
            actions: [
              { label: '查看已归档任务', onClick: () => openArchive.current(id) },
              { label: '撤销', onClick: () => void setTaskArchived(id, false, task.archived_at) },
            ],
          })
        } else {
          toast.success(`已恢复「${task.name}」`, { replaceKey })
        }
        return true
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === TASK_ARCHIVE_CHANGED_CODE) {
          toast.info('任务归档状态已变化，本次撤销已失效')
        } else {
          const operation = archived ? '归档' : '恢复'
          toast.error(`${operation}任务失败：${formatErrorMessage(error)}`)
        }
        return false
      } finally {
        pending.current.delete(id)
      }
    },
    [toast, updateTask]
  )
}
