import { type ComponentType, createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ArchivedTask, Project } from '../../src/shared/types.ts'

interface RestoreButtonProps {
  'aria-label': string
  children: ReactNode
  onClick: () => void
}

const restoreClicks = vi.hoisted(() => new Map<string, () => void>())
vi.mock('@/ui', async () => {
  const { Button } = await vi.importActual<{ Button: ComponentType<RestoreButtonProps> }>(
    '../../src/ui/Button.tsx'
  )
  const { EmptyState } = await vi.importActual<{ EmptyState: ComponentType }>(
    '../../src/ui/EmptyState.tsx'
  )
  const { cn } = await import('../../src/ui/cn.ts')
  return {
    Button: (props: RestoreButtonProps) => {
      restoreClicks.set(props['aria-label'], props.onClick)
      return createElement(Button, props)
    },
    EmptyState,
    cn,
  }
})

const { ArchivedTasksSection } = await vi.importActual<{
  ArchivedTasksSection: ComponentType<{
    archivedTasks: readonly ArchivedTask[]
    projects: readonly Project[]
    target: { taskId: string } | null
    onRestoreTask: (id: string) => Promise<boolean>
  }>
}>('../../src/renderer/src/components/settings/ArchivedTasksSection.tsx')

const project: Project = {
  id: 'p1',
  name: 'Studio 开发',
  directories: [],
  root_dir: '',
  created_at: 0,
  updated_at: 0,
  emoji: null,
}
const newest: ArchivedTask = {
  id: 't-ui',
  name: '归档界面',
  project_id: project.id,
  root_node_id: 'n-ui',
  archived_at: new Date(2026, 11, 22, 9, 8, 7).getTime(),
  created_at: 0,
  updated_at: 0,
}
const older: ArchivedTask = {
  ...newest,
  id: 't-notes',
  name: '开发笔记',
  project_id: null,
  root_node_id: 'n-notes',
  archived_at: newest.archived_at - 60_000,
}
const renderArchive = (
  archivedTasks: readonly ArchivedTask[],
  target: { taskId: string } | null = null,
  onRestoreTask = vi.fn<(id: string) => Promise<boolean>>().mockResolvedValue(true)
) => {
  restoreClicks.clear()
  return renderToStaticMarkup(
    createElement(ArchivedTasksSection, {
      archivedTasks,
      projects: [project],
      target,
      onRestoreTask,
    })
  )
}

describe('archived task settings', () => {
  it('shows the tasks in projection order with their origin and exact archive time', () => {
    const html = renderArchive([newest, older], { taskId: older.id })
    expect(html.indexOf('归档界面')).toBeLessThan(html.indexOf('开发笔记'))
    expect(html).toContain('Studio 开发')
    expect(html).toContain('独立任务')
    expect(html).toContain('2026-12-22 09:08:07')
    expect(html).toContain(`dateTime="${new Date(newest.archived_at).toISOString()}"`)
    expect(html).toContain(`data-archived-task-id="${older.id}" data-target="true"`)
  })

  it('keeps the list when a notification target disappears and renders the empty state', () => {
    const html = renderArchive([older], { taskId: newest.id })
    expect(html).toContain('开发笔记')
    expect(html).not.toContain('data-target=')
    expect(renderArchive([], { taskId: newest.id })).toContain('暂无已归档任务')
  })

  it('submits one restore per task during a request, including across Settings visits', async () => {
    const pending = Promise.withResolvers<boolean>()
    const onRestore = vi
      .fn<(id: string) => Promise<boolean>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(true)
    const label = `恢复「${newest.name}」`
    renderArchive([newest, older], null, onRestore)
    const click = restoreClicks.get(label)
    expect(click).toBeDefined()
    click?.()
    click?.()

    const html = renderArchive([newest, older], { taskId: newest.id }, onRestore)
    expect(html).toContain('恢复中…')
    expect(html.match(/aria-disabled="true"/g)).toHaveLength(1)
    restoreClicks.get(label)?.()
    expect(onRestore.mock.calls).toEqual([[newest.id]])

    pending.resolve(false)
    await pending.promise
    expect(renderArchive([newest, older], null, onRestore)).not.toContain('恢复中…')
    restoreClicks.get(label)?.()
    expect(onRestore.mock.calls).toEqual([[newest.id], [newest.id]])
    await Promise.resolve()
  })
})
