import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SetTaskArchivedInput, Task } from '../../src/shared/project-task-types.ts'

const setTaskArchived = vi.hoisted(() => vi.fn<(input: SetTaskArchivedInput) => Promise<Task>>())
vi.mock('../../src/renderer/src/api.ts', () => ({ api: { setTaskArchived } }))
vi.mock('@/ui', () => import('../../src/ui/format-error.ts'))

interface Notice {
  replaceKey: string
  actions?: { label: string; onClick: () => void }[]
}

const toast = {
  success: vi.fn<(text: string, notice: Notice) => void>(),
  info: vi.fn(),
  error: vi.fn(),
}
const updateTask = vi.fn()
const openArchivedTask = vi.fn()
type ArchiveAction = (id: string, archived: boolean) => Promise<boolean>
const { useTaskArchive } = await vi.importActual<{
  useTaskArchive: (
    notifications: typeof toast,
    update: (task: Task) => void,
    open: (id: string) => void
  ) => ArchiveAction
}>('../../src/renderer/src/hooks/useTaskArchive.ts')

const archived: Task = {
  id: 'task-1',
  project_id: 'p1',
  name: '任务',
  root_node_id: 'n1',
  pinned_at: 1,
  archived_at: 30,
  created_at: 10,
  updated_at: 30,
}

const showNotice = async () => {
  let change!: ArchiveAction
  const Probe = () => {
    change = useTaskArchive(toast, updateTask, openArchivedTask)
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  setTaskArchived.mockResolvedValueOnce(archived)
  expect(await change(archived.id, true)).toBe(true)
  const notice = toast.success.mock.calls[0]![1]
  expect(notice.actions?.map(({ label }) => label)).toEqual(['查看已归档任务', '撤销'])
  return { change, notice, view: notice.actions![0]!.onClick, undo: notice.actions![1]!.onClick }
}

describe('archive feedback', () => {
  beforeEach(() => vi.resetAllMocks())

  it('opens the specific archive entry without issuing another write', async () => {
    const { view } = await showNotice()
    view()
    expect(openArchivedTask).toHaveBeenCalledExactlyOnceWith(archived.id)
    expect(setTaskArchived).toHaveBeenCalledOnce()
  })

  it('accepts only one pending restore across the toast and Settings', async () => {
    const { change, notice, undo } = await showNotice()
    const restore = Promise.withResolvers<Task>()
    setTaskArchived.mockReturnValueOnce(restore.promise)
    undo()
    undo()
    expect(await change(archived.id, false)).toBe(false)
    expect(setTaskArchived).toHaveBeenCalledTimes(2)
    expect(setTaskArchived).toHaveBeenLastCalledWith({
      id: archived.id,
      archived: false,
      expected_archived_at: archived.archived_at,
    })
    const restored = { ...archived, archived_at: null, updated_at: 31 }
    restore.resolve(restored)
    await restore.promise
    expect(updateTask).toHaveBeenLastCalledWith(restored)
    expect(toast.success).toHaveBeenLastCalledWith('已恢复「任务」', {
      replaceKey: notice.replaceKey,
    })
  })

  it('reports stale undo and lets a failed restore be retried', async () => {
    const { change, undo } = await showNotice()
    setTaskArchived.mockRejectedValueOnce(
      Object.assign(new Error('changed'), { code: 'task_archive_changed' })
    )
    undo()
    await Promise.resolve()
    expect(toast.info).toHaveBeenCalledWith('任务归档状态已变化，本次撤销已失效')
    expect(updateTask).toHaveBeenCalledOnce()

    setTaskArchived.mockRejectedValueOnce(new Error('离线'))
    expect(await change(archived.id, false)).toBe(false)
    expect(toast.error).toHaveBeenCalledWith('恢复任务失败：离线')
    setTaskArchived.mockResolvedValueOnce({ ...archived, archived_at: null, updated_at: 32 })
    expect(await change(archived.id, false)).toBe(true)
  })
})
