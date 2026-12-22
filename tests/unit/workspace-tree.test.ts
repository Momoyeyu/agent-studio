import { createElement, type DragEvent } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildTaskGroups,
  buildTaskNavigation,
  canMoveTask,
  groupName,
} from '../../src/renderer/src/components/workspace-tree.ts'
import { useDragScroll } from '../../src/renderer/src/hooks/useDragScroll.ts'
import { useTaskDrag } from '../../src/renderer/src/hooks/useTaskDrag.ts'
import type {
  AgentNode,
  CommandPreset,
  MoveTaskInput,
  Project,
  Task,
} from '../../src/shared/types.ts'

const bridge = vi.hoisted(() => ({
  moveTask: vi.fn<(input: MoveTaskInput) => Promise<Task>>(),
  error: vi.fn(),
}))
vi.mock('../../src/renderer/src/api.ts', () => ({ api: { moveTask: bridge.moveTask } }))
const project = (id: string, name: string): Project => ({
  id,
  name,
  directories: [],
  root_dir: '',
  created_at: 1,
  updated_at: 1,
  emoji: null,
})
const task = (id: string, projectId: string | null, name: string): Task => ({
  id,
  name,
  project_id: projectId,
  root_node_id: `root-${id}`,
  storage_dir: `/data/${id}`,
  created_at: 1,
  updated_at: 1,
})
const alpha = project('p1', '开发')
const beta = project('p2', '文档')
const projects = [alpha, beta]
const standalone = task('t1', null, '阅读笔记')
const team = task('t2', alpha.id, 'Studio')
const other = task('t3', alpha.id, 'API')
const tasks = [team, standalone, other]
const nodes = [
  { id: 'root-t2', task_id: 't2', name: 'Dev', role: 'leader', preset_id: 'codex' },
  { id: 'root-t1', task_id: 't1', name: 'Writer', role: 'worker', preset_id: 'claude' },
  { id: 'qa', parent_id: 'root-t2', task_id: 't2', name: 'QA', role: 'worker', preset_id: 'codex' },
] as AgentNode[]
const presets = [{ id: 'codex', display_name: 'Codex CLI' }] as CommandPreset[]
const search = (query: string, dragging = false) =>
  buildTaskGroups(projects, tasks, nodes, presets, query, dragging)

describe('project, task and Agent sidebar', () => {
  it('keeps standalone and empty projects as destinations even before the first task', () => {
    expect(buildTaskGroups([], [], [], [], '')).toEqual([{ project: null, tasks: [] }])
    const groups = search('')
    expect(groups.map(({ project }) => groupName(project))).toEqual(['独立任务', '开发', '文档'])
    expect(groups.map((group) => group.tasks.map((item) => item.task.id))).toEqual([
      ['t1'],
      ['t2', 't3'],
      [],
    ])
    expect(groups[1]!.tasks[0]!.nodes.map((node) => node.id)).toEqual(['root-t2', 'qa'])
    expect(groups[1]!.tasks[1]!.nodes).toEqual([])
  })

  it('moves a complete team to the independent group without reassigning any Agent', () => {
    const moved = { ...team, project_id: null }
    const groups = buildTaskGroups(projects, [moved, standalone, other], nodes, presets, '')
    expect(groups[0]!.tasks[0]).toMatchObject({ task: moved, nodes: [nodes[0], nodes[2]] })
    expect(groups[1]!.tasks.map((item) => item.task)).toEqual([other])
  })

  it('searches names, roles and CLI labels while keeping the matching Agent’s ancestors', () => {
    expect(search('开发')[0]!.tasks).toHaveLength(2)
    expect(search(' 文档 ')).toEqual([{ project: beta, tasks: [] }])
    expect(search('api')[0]!.tasks[0]!.task).toBe(other)
    const hits = search(' QAmissing ')
    expect(hits).toEqual([])
    expect(search('  qa  CLI  ')[0]!.tasks).toEqual([
      { task: team, nodes: [nodes[0], nodes[2]], agentQuery: 'qa  cli' },
    ])
    expect(search('leader')[0]!.tasks[0]!.task).toBe(team)
  })

  it('reveals filtered-out drop targets without replacing the source task', () => {
    expect(search('阅读')).toHaveLength(1)
    const visible = search('阅读', true)
    expect(visible.map((group) => group.project)).toEqual([null, alpha, beta])
    expect(visible.flatMap((group) => group.tasks.map((item) => item.task))).toEqual([standalone])
  })

  it('projects live pins above their original groups with the most recent first', () => {
    const pinnedTeam = { ...team, pinned_at: 1 }
    const pinnedIndependent = { ...standalone, pinned_at: 2 }
    const navigation = (current: Task[], query = '') =>
      buildTaskNavigation(buildTaskGroups(projects, current, nodes, presets, query))
    const initial = navigation([pinnedTeam, pinnedIndependent, other])
    expect(initial.pinned.map(({ task }) => task)).toEqual([pinnedIndependent, pinnedTeam])
    expect(initial.pinned[0]?.project).toBeNull()
    expect(initial.pinned[1]?.project).toBe(alpha)
    expect(initial.pinned[1]?.task).toBe(initial.projects[0]?.tasks[0]?.task)

    const moved = { ...pinnedTeam, project_id: beta.id, name: 'Renamed Studio' }
    const afterMove = navigation([moved, pinnedIndependent, other])
    expect(afterMove.pinned[1]).toMatchObject({ task: moved, project: beta })
    expect(afterMove.pinned[1]?.task).toBe(afterMove.projects[1]?.tasks[0]?.task)
    expect(
      navigation([moved, pinnedIndependent, other], 'qa').pinned.map(({ task }) => task)
    ).toEqual([moved])

    const unpinned = { ...moved, pinned_at: null }
    const afterUnpin = navigation([unpinned, other])
    expect(afterUnpin.pinned).toEqual([])
    expect(afterUnpin.projects[1]?.tasks[0]?.task).toBe(unpinned)
  })

  it('rejects stale sources, missing targets and same-group moves', () => {
    expect(canMoveTask(null, alpha.id, tasks, projects)).toBe(false)
    expect(canMoveTask(team, alpha.id, tasks, projects)).toBe(false)
    expect(canMoveTask(standalone, null, tasks, projects)).toBe(false)
    expect(canMoveTask(team, beta.id, [{ ...team, project_id: null }], projects)).toBe(false)
    expect(canMoveTask(team, null, [], projects)).toBe(false)
    expect(canMoveTask(team, beta.id, tasks, [alpha])).toBe(false)
    expect(canMoveTask(team, beta.id, tasks, projects)).toBe(true)
    expect(canMoveTask(team, null, tasks, projects)).toBe(true)
    expect(canMoveTask(standalone, alpha.id, tasks, projects)).toBe(true)
  })
})

const dragFixture = () => {
  const onMoved = vi.fn()
  let drag!: ReturnType<typeof useTaskDrag>
  const Probe = () => {
    drag = useTaskDrag(tasks, projects, onMoved, bridge.error)
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  const values = new Map<string, string>()
  const event = {
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    dataTransfer: {
      setData: (key: string, value: string) => values.set(key, value),
      getData: (key: string) => values.get(key) ?? '',
    },
  } as unknown as DragEvent
  return { drag, onMoved, event, values }
}

describe('task drag ownership and submission', () => {
  beforeEach(() => vi.clearAllMocks())

  it('accepts a local task once and only submits the new project id', async () => {
    const { drag, event, onMoved, values } = dragFixture()
    const moved = { ...team, project_id: null }
    bridge.moveTask.mockResolvedValueOnce(moved)
    drag.startDrag(team, event)
    expect(values.has('text/plain')).toBe(false)
    const target = drag.dropProps(null)
    target.onDragOverCapture(event)
    expect(event.dataTransfer.dropEffect).toBe('move')
    target.onDropCapture(event)
    target.onDropCapture(event)
    expect(bridge.moveTask.mock.calls).toEqual([[{ id: team.id, project_id: null }]])
    await Promise.resolve()
    expect(onMoved).toHaveBeenCalledWith(moved)
    expect(onMoved).toHaveBeenCalledOnce()
  })

  it('leaves Agent and external drags alone, and ignores cancelled and mismatched drops', () => {
    const { drag, event, values } = dragFixture()
    values.set('text/plain', team.id)
    const target = drag.dropProps(beta)
    target.onDragOverCapture(event)
    target.onDropCapture(event)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(event.stopPropagation).not.toHaveBeenCalled()
    drag.startDrag(team, event)
    drag.endDrag()
    target.onDropCapture(event)
    drag.startDrag(team, event)
    values.clear()
    target.onDropCapture(event)
    expect(bridge.moveTask).not.toHaveBeenCalled()
  })

  it('does not change the store when a move is refused', async () => {
    const { drag, event, onMoved } = dragFixture()
    bridge.moveTask.mockRejectedValueOnce(new Error('项目不存在'))
    drag.startDrag(standalone, event)
    drag.dropProps(alpha).onDropCapture(event)
    await Promise.resolve()
    expect(bridge.error).toHaveBeenCalledWith(new Error('项目不存在'))
    expect(onMoved).not.toHaveBeenCalled()
  })
})

describe('sidebar drag scrolling', () => {
  it('scrolls toward either edge, stops in the middle and cancels on leaving', () => {
    let scroll!: ReturnType<typeof useDragScroll>
    const Probe = () => {
      scroll = useDragScroll(true)
      return null
    }
    renderToStaticMarkup(createElement(Probe))
    let frame!: FrameRequestCallback
    const cancel = vi.fn()
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
      frame = fn
      return 42
    })
    vi.stubGlobal('cancelAnimationFrame', cancel)
    const list = {
      getBoundingClientRect: () => ({ top: 100, bottom: 500 }),
      scrollTop: 200,
      clientHeight: 400,
      scrollHeight: 1100,
      contains: () => false,
    }
    const eventAt = (clientY: number) =>
      ({ clientY, currentTarget: list }) as unknown as DragEvent<HTMLElement>
    try {
      scroll.onDragOverCapture(eventAt(496))
      frame(performance.now() + 16)
      expect(list.scrollTop).toBeGreaterThan(200)
      scroll.onDragOverCapture(eventAt(300))
      expect(cancel).toHaveBeenCalledWith(42)
      list.scrollTop = 200
      scroll.onDragOverCapture(eventAt(104))
      frame(performance.now() + 16)
      expect(list.scrollTop).toBeLessThan(200)
      scroll.onDragLeaveCapture(eventAt(90))
      expect(cancel).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
