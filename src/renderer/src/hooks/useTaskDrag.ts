import { type DragEvent, useCallback, useEffect, useRef, useState } from 'react'
import type { Project, Task } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { canMoveTask } from '../components/workspace-tree.ts'

const TASK_MIME = 'application/x-agent-studio-task'

export const useTaskDrag = (
  tasks: Task[],
  projects: Project[],
  onMoved: (task: Task) => void,
  onError: (error: unknown) => void
) => {
  const source = useRef<Task | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [movingId, setMovingId] = useState<string | null>(null)
  // null is a valid destination (independent tasks). undefined means no target.
  const [hovered, setHovered] = useState<string | null | undefined>()

  const endDrag = useCallback(() => {
    source.current = null
    setDraggingId(null)
    setHovered(undefined)
  }, [])
  // A remote move or delete can unmount the source before its dragend fires.
  useEffect(() => {
    const task = source.current
    if (
      task &&
      !tasks.some(({ id, project_id }) => id === task.id && project_id === task.project_id)
    )
      endDrag()
  }, [tasks, endDrag])

  const startDrag = (task: Task, event: DragEvent) => {
    if (movingId) {
      event.preventDefault()
      return
    }
    source.current = task
    setDraggingId(task.id)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(TASK_MIME, task.id)
  }

  const move = async (task: Task, project: Project | null) => {
    setMovingId(task.id)
    try {
      const moved = await api.moveTask({ id: task.id, project_id: project?.id ?? null })
      onMoved(moved)
    } catch (error) {
      onError(error)
    } finally {
      setMovingId(null)
    }
  }

  const dropProps = (project: Project | null) => {
    const id = project?.id ?? null
    return {
      onDragOverCapture(event: DragEvent) {
        if (!source.current) return
        event.stopPropagation()
        if (!canMoveTask(source.current, id, tasks, projects)) {
          setHovered(undefined)
          return
        }
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        setHovered(id)
      },
      onDragLeaveCapture(event: DragEvent) {
        if (!source.current || event.currentTarget.contains(event.relatedTarget as Node | null))
          return
        setHovered((prev) => (prev === id ? undefined : prev))
      },
      onDropCapture(event: DragEvent) {
        const task = source.current
        if (!task) return
        event.preventDefault()
        event.stopPropagation()
        endDrag()
        if (event.dataTransfer.getData(TASK_MIME) !== task.id) return
        if (canMoveTask(task, id, tasks, projects)) void move(task, project)
      },
    }
  }

  return { draggingId, movingId, hovered, startDrag, endDrag, dropProps }
}
