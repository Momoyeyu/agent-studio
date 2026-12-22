import { ArchiveRestore } from 'lucide-react'
import { type Ref, useEffect, useRef, useSyncExternalStore } from 'react'
import { Button, EmptyState } from '@/ui'
import type { ArchivedTask, Project } from '../../../../shared/types.ts'
import { formatReportTimestamp } from '../../reports-types.ts'
import { SettingGroup } from './SettingGroup.tsx'

interface ArchivedTasksSectionProps {
  archivedTasks: readonly ArchivedTask[]
  projects: readonly Project[]
  target: { taskId: string } | null
  onRestoreTask: (taskId: string) => Promise<boolean>
}

// Notification navigation can remount Settings while a restore is in flight.
const restoringTaskIds = new Set<string>()
const restoreListeners = new Set<() => void>()

const subscribeToRestores = (listener: () => void) => {
  restoreListeners.add(listener)
  return () => {
    restoreListeners.delete(listener)
  }
}

const setRestoring = (taskId: string, restoring: boolean) => {
  if (restoring) restoringTaskIds.add(taskId)
  else restoringTaskIds.delete(taskId)
  for (const listener of restoreListeners) listener()
}

const ArchivedTaskRow = ({
  task,
  projectName,
  targetRef,
  onRestoreTask,
}: Pick<ArchivedTasksSectionProps, 'onRestoreTask'> & {
  task: ArchivedTask
  projectName: string
  targetRef?: Ref<HTMLLIElement>
}) => {
  const isRestoring = () => restoringTaskIds.has(task.id)
  const restoring = useSyncExternalStore(subscribeToRestores, isRestoring, isRestoring)
  const handleRestore = async () => {
    if (isRestoring()) return
    setRestoring(task.id, true)
    try {
      await onRestoreTask(task.id)
    } finally {
      setRestoring(task.id, false)
    }
  }
  const archivedAt = formatReportTimestamp(task.archived_at).absolute

  return (
    <li
      ref={targetRef}
      tabIndex={-1}
      data-archived-task-id={task.id}
      data-target={targetRef ? true : undefined}
      className="flex items-center justify-between gap-4 px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring data-[target=true]:bg-selected"
    >
      <div className="min-w-0">
        <p className="font-medium wrap-anywhere text-ink">{task.name}</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[12.5px] text-muted">
          <span className="truncate" title={projectName}>
            {projectName}
          </span>
          {archivedAt && (
            <span className="whitespace-nowrap">
              归档于 <time dateTime={new Date(task.archived_at).toISOString()}>{archivedAt}</time>
            </span>
          )}
        </div>
      </div>
      <Button
        size="sm"
        variant="secondary"
        aria-label={`恢复「${task.name}」`}
        aria-busy={restoring || undefined}
        aria-disabled={restoring || undefined}
        onClick={() => void handleRestore()}
        className="aria-disabled:opacity-45"
      >
        <ArchiveRestore aria-hidden="true" />
        {restoring ? '恢复中…' : '恢复'}
      </Button>
    </li>
  )
}

export const ArchivedTasksSection = ({
  archivedTasks,
  projects,
  target,
  onRestoreTask,
}: ArchivedTasksSectionProps) => {
  const targetRow = useRef<HTMLLIElement>(null)
  const hasTarget = archivedTasks.some(({ id }) => id === target?.taskId)
  useEffect(() => {
    if (!target || !hasTarget) return
    const frame = requestAnimationFrame(() => {
      targetRow.current?.focus({ preventScroll: true })
      targetRow.current?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [target, hasTarget])

  const projectNames = new Map(projects.map(({ id, name }) => [id, name]))
  return (
    <SettingGroup>
      {archivedTasks.length === 0 ? (
        <EmptyState size="sm" title="暂无已归档任务" />
      ) : (
        <ul aria-label="已归档任务" className="divide-y divide-line">
          {archivedTasks.map((task) => (
            <ArchivedTaskRow
              key={task.id}
              task={task}
              projectName={
                task.project_id === null
                  ? '独立任务'
                  : (projectNames.get(task.project_id) ?? '项目不可用')
              }
              targetRef={task.id === target?.taskId ? targetRow : undefined}
              onRestoreTask={onRestoreTask}
            />
          ))}
        </ul>
      )}
    </SettingGroup>
  )
}
