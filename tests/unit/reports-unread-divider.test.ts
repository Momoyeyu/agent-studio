import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStickToBottomController } from '../../src/renderer/src/components/chat/chat-scroll.ts'
import { useChatStickToBottom } from '../../src/renderer/src/components/chat/use-chat-stick-to-bottom.ts'
import { useAutoMarkRead } from '../../src/renderer/src/hooks/useAutoMarkRead.ts'
import { useUnreadReportDivider } from '../../src/renderer/src/hooks/useReportsPanelData.ts'
import { useReportsSync } from '../../src/renderer/src/hooks/useReportsSync.ts'
import { useReportsViewport } from '../../src/renderer/src/hooks/useReportsViewport.ts'
import { useWorkspacePanels } from '../../src/renderer/src/hooks/useWorkspacePanels.ts'
import { clearReadSurface, setReadSurface } from '../../src/renderer/src/read-state.ts'
import {
  findFirstUnreadReportId,
  hasWorkspaceScopeChanged,
  type UserReport,
} from '../../src/renderer/src/reports-types.ts'
import { parseSelectionMemory } from '../../src/renderer/src/selection-memory.ts'
import { createStoreCollections } from '../../src/renderer/src/store-events.ts'
import { useReportsStore } from '../../src/renderer/src/store-reports.ts'
import { useSelectionActions } from '../../src/renderer/src/store-selection.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const reportsApi = vi.hoisted(() => ({
  listReports: vi.fn(),
  markReportsRead: vi.fn<(taskId: string, readAt: number) => Promise<void>>(async () => undefined),
  markNodeRead: vi.fn(async () => undefined),
}))

vi.mock('../../src/renderer/src/api.ts', () => ({ api: reportsApi }))

const hookHarness = vi.hoisted(() => {
  const refs: Array<{ current: unknown }> = []
  const states: unknown[] = []
  const effects: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
  const callbacks: Array<{ deps?: unknown[]; fn: unknown }> = []
  let refIndex = 0
  let stateIndex = 0
  let effectIndex = 0
  let callbackIndex = 0
  let pending: Array<() => void> = []

  const changed = (prev: unknown[] | undefined, next: unknown[] | undefined) =>
    !prev || !next || prev.length !== next.length || next.some((dep, i) => !Object.is(dep, prev[i]))

  return {
    useRef(initial: unknown) {
      const index = refIndex++
      if (!refs[index]) refs[index] = { current: initial }
      return refs[index]
    },
    useState(initial: unknown) {
      const index = stateIndex++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const setState = (next: unknown) => {
        states[index] =
          typeof next === 'function' ? (next as (v: unknown) => unknown)(states[index]) : next
      }
      return [states[index], setState]
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const index = callbackIndex++
      const prev = callbacks[index]
      if (prev && !changed(prev.deps, deps)) return prev.fn
      callbacks[index] = { fn, deps }
      return fn
    },
    useLayoutEffect(effect: () => unknown, deps?: unknown[]) {
      const index = effectIndex++
      const prev = effects[index]
      if (prev && !changed(prev.deps, deps)) return
      pending.push(() => {
        prev?.cleanup?.()
        const cleanup = effect()
        effects[index] = {
          deps,
          cleanup: typeof cleanup === 'function' ? (cleanup as () => void) : undefined,
        }
      })
    },
    flush() {
      for (const run of pending) run()
      pending = []
    },
    render<T>(hook: () => T): T {
      refIndex = 0
      stateIndex = 0
      effectIndex = 0
      callbackIndex = 0
      pending = []
      const result = hook()
      for (const run of pending) run()
      pending = []
      return result
    },
    reset() {
      for (const effect of effects) effect.cleanup?.()
      refs.length = 0
      states.length = 0
      effects.length = 0
      callbacks.length = 0
      pending = []
    },
  }
})

vi.mock('react', () => ({
  useCallback: hookHarness.useCallback,
  useEffect: hookHarness.useLayoutEffect,
  useLayoutEffect: hookHarness.useLayoutEffect,
  useMemo: (fn: () => unknown) => fn(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  useRef: hookHarness.useRef,
  useState: hookHarness.useState,
}))

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPORTS_PANEL_TSX = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/components/ReportsPanel.tsx'),
  'utf8'
)
const report = (id: string, taskId: string, createdAt: number): UserReport =>
  ({
    id,
    task_id: taskId,
    node_id: 'n1',
    node_name: 'Lead',
    title: id,
    body: id,
    created_at: createdAt,
  }) as UserReport

describe('Report cache after a disconnect', () => {
  it('refreshes a previously empty background task and distinguishes its first loaded watermark', async () => {
    hookHarness.reset()
    reportsApi.listReports.mockReset().mockResolvedValue({ items: [], lastReadAt: null })
    const store = () => hookHarness.render(() => useReportsStore('t1'))
    await Promise.all([store().refreshReports('t1'), store().refreshReports('t2')])
    reportsApi.listReports.mockImplementation(async (id: string) => ({
      items: id === 't2' ? [report('r-new', 't2', 200)] : [],
      lastReadAt: null,
    }))
    store().syncReportsAfterReconnect(new Set(['t1', 't2']), 't1')
    for (let step = 0; step < 5; step += 1) await Promise.resolve()
    expect(store().reportsByTask.t2?.map(({ id }) => id)).toEqual(['r-new'])
    expect(store().reportsLastReadByTask).toEqual({ t1: null, t2: null })
  })

  it('coalesces empty-cache hydration and ignores a late reply for a deleted task', async () => {
    hookHarness.reset()
    const response = Promise.withResolvers<{ items: UserReport[]; lastReadAt: null }>()
    reportsApi.listReports.mockReset().mockReturnValueOnce(response.promise)
    const store = () => hookHarness.render(() => useReportsStore('t1'))
    const pending = store().refreshReports('t2', true)
    await store().refreshReports('t2', true)
    expect(reportsApi.listReports).toHaveBeenCalledOnce()
    store().pruneReportsForTasks(new Set(['t2']))
    response.resolve({ items: [report('orphan', 't2', 200)], lastReadAt: null })
    await pending
    expect(store().reportsByTask.t2).toBeUndefined()
    expect(store().reportsLastReadByTask.t2).toBeUndefined()
  })
})

describe('cold report divider', () => {
  it('waits for the first valid watermark and freezes that value for the open view', () => {
    hookHarness.reset()
    const reports = [report('r1', 't1', 100), report('r2', 't1', 200)]
    const read = (watermarks: Record<string, number | null>) =>
      hookHarness.render(() => useUnreadReportDivider(reports, 't1', watermarks))
    expect(read({})).toBeNull()
    expect(read({ t1: 150 })).toBe('r2')
    expect(read({ t1: 250 })).toBe('r2')
  })
})

describe('findFirstUnreadReportId', () => {
  const reports = [report('r1', 't1', 100), report('r2', 't1', 200), report('r3', 't2', 300)]

  it('returns the first report newer than the per-task read watermark', () => {
    expect(findFirstUnreadReportId(reports, { t1: 150, t2: 300 })).toBe('r2')
    expect(findFirstUnreadReportId(reports, { t1: 200, t2: 250 })).toBe('r3')
  })

  it('distinguishes unloaded watermarks from never-read and fully read tasks', () => {
    expect(findFirstUnreadReportId(reports, {})).toBeNull()
    expect(findFirstUnreadReportId(reports, { t1: null, t2: 300 })).toBe('r1')
    expect(findFirstUnreadReportId(reports, { t1: 250, t2: 350 })).toBeNull()
    expect(findFirstUnreadReportId([], {})).toBeNull()
  })
})

describe('hasWorkspaceScopeChanged', () => {
  it('detects project and task switches but ignores unchanged scope', () => {
    expect(
      hasWorkspaceScopeChanged({ projectId: 'p1', taskId: 't1' }, { projectId: 'p1', taskId: 't2' })
    ).toBe(true)
    expect(
      hasWorkspaceScopeChanged({ projectId: 'p1', taskId: 't1' }, { projectId: 'p2', taskId: 't1' })
    ).toBe(true)
    expect(
      hasWorkspaceScopeChanged({ projectId: 'p1', taskId: 't1' }, { projectId: 'p1', taskId: 't1' })
    ).toBe(false)
  })
})

describe('read eligibility by visible workspace and focus', () => {
  const toast = { success: vi.fn() } as Parameters<typeof useWorkspacePanels>[0]
  const refreshReports = vi.fn(async () => undefined)
  const watermarks = { t1: null, t2: null }
  const reportTasks = ['t1', 't2']
  const windowHost = new EventTarget()
  const documentHost = Object.assign(new EventTarget(), {
    hasFocus: vi.fn(() => true),
    visibilityState: 'visible',
  })

  beforeEach(() => {
    hookHarness.reset()
    vi.clearAllMocks()
    documentHost.hasFocus.mockReturnValue(true)
    documentHost.visibilityState = 'visible'
    vi.stubGlobal('window', windowHost)
    vi.stubGlobal('document', documentHost)
  })

  afterEach(() => {
    hookHarness.reset()
    clearReadSurface('n-read', 'chat')
    clearReadSurface('n-read', 'terminal')
    vi.unstubAllGlobals()
  })

  it('refreshes and counts project reports without marking them from the workspace header', () => {
    const reportsByTask = { t1: [report('r1', 't1', 100)], t2: [report('r2', 't2', 150)] }
    const render = (settingsOpen: boolean) =>
      hookHarness.render(() =>
        useReportsSync({
          taskId: 't1',
          scope: 'project',
          projectTaskIds: reportTasks,
          panelVisible: !settingsOpen,
          reportsByTask,
          reportsLastReadByTask: watermarks,
          refreshReports,
        })
      )
    expect(render(true).unreadCount).toBe(2)
    expect(refreshReports).not.toHaveBeenCalled()
    expect(render(false).unreadCount).toBe(2)
    expect(refreshReports.mock.calls).toEqual([
      ['t1', true],
      ['t2', true],
    ])
    windowHost.dispatchEvent(new Event('focus'))
    expect(refreshReports.mock.calls.slice(-2)).toEqual([
      ['t1', false],
      ['t2', false],
    ])
    expect(reportsApi.markReportsRead).not.toHaveBeenCalled()
  })

  it('collapses the reports panel before switching task or project', () => {
    const render = (projectId: string, taskId: string) =>
      hookHarness.render(() => useWorkspacePanels(toast, projectId, taskId, watermarks))
    expect(render('p1', 't1').reportsPanelOpen).toBe(true)
    const changedTask = render('p1', 't2')
    expect(changedTask.reportsPanelOpen).toBe(false)
    changedTask.setReportsPanelOpen(true)
    expect(render('p1', 't2').reportsPanelOpen).toBe(true)
    expect(render('p2', 't1').reportsPanelOpen).toBe(false)
  })

  it('does not clear unread messages when selecting a node or following a notification', () => {
    const node = { id: 'n-read', task_id: 't1', unread_count: 1 } as AgentNode
    const collections = { current: createStoreCollections() }
    collections.current.nodes = [node]
    collections.current.tasks = [
      {
        id: 't1',
        project_id: 'p1',
        name: 'Task',
        root_node_id: node.id,
        created_at: 1,
        updated_at: 1,
      },
    ]
    const memory = parseSelectionMemory(null)
    const setNodeId = vi.fn()
    const actions = hookHarness.render(() =>
      useSelectionActions(
        collections,
        { current: 't1' },
        {
          setProjectId: vi.fn(),
          setTaskId: vi.fn(),
          setNodeId,
          setTasks: vi.fn(),
          setNodes: vi.fn(),
        },
        { getMemory: () => memory, commitMemory: vi.fn(), syncPrunedMemory: vi.fn() }
      )
    )
    actions.selectNode(node.id)
    actions.navigateToNode({ projectId: 'p1', taskId: 't1', nodeId: node.id })
    expect(setNodeId.mock.calls).toEqual([[node.id], [node.id]])
    expect(reportsApi.markNodeRead).not.toHaveBeenCalled()
  })

  it('keeps new node messages unread in settings, another view, or an inactive window', () => {
    const node = { id: 'n-read', task_id: 't1', unread_count: 1 } as AgentNode
    setReadSurface(node.id, 'chat', true)
    hookHarness.render(() => useAutoMarkRead(node, 'terminal'))
    expect(reportsApi.markNodeRead).not.toHaveBeenCalled()
    hookHarness.render(() => useAutoMarkRead(node, null))
    setReadSurface(node.id, 'chat', false)
    setReadSurface(node.id, 'chat', true)
    expect(reportsApi.markNodeRead).not.toHaveBeenCalled()

    documentHost.hasFocus.mockReturnValue(false)
    hookHarness.render(() => useAutoMarkRead(node, 'chat'))
    expect(reportsApi.markNodeRead).not.toHaveBeenCalled()

    documentHost.hasFocus.mockReturnValue(true)
    windowHost.dispatchEvent(new Event('focus'))
    expect(reportsApi.markNodeRead.mock.calls).toEqual([['t1', 'n-read']])
  })
})

describe('ReportsPanel layout', () => {
  it('shares the WebKit selection boundary with chat without clipping scrollable Markdown', () => {
    const renderer = join(REPO_ROOT, 'src/renderer/src')
    const chat = readFileSync(join(renderer, 'components/chat/ChatView.tsx'), 'utf8')
    const css = readFileSync(join(renderer, 'index.css'), 'utf8')
    for (const view of [REPORTS_PANEL_TSX, chat]) {
      expect(view).toContain('as-reading-column')
    }
    const column = css.match(/\.as-reading-column\s*\{([^}]*)\}/)?.[1]
    expect(column).toContain('display: flex')
    expect(column).toContain('flex-direction: column')
    expect(column).not.toContain('overflow')
    expect(css).toContain('.as-reading-column ::selection')
  })

  it('removes the duplicate collapse button, keeping only the overlay expand/restore toggle', () => {
    expect(REPORTS_PANEL_TSX).not.toContain('PanelRightClose')
    expect(REPORTS_PANEL_TSX).not.toContain('收起汇报面板')
    expect(REPORTS_PANEL_TSX).toContain('展开为宽抽屉阅读')
    expect(REPORTS_PANEL_TSX).toContain('data-reports-unread-divider="true"')
  })
})

describe('useUnreadReportDivider', () => {
  beforeEach(() => hookHarness.reset())

  it('keeps the opening unread watermark after markReportsRead clears unread state, and refreshes per viewKey', () => {
    const reports = [report('r1', 't1', 100), report('r2', 't1', 200)]
    expect(hookHarness.render(() => useUnreadReportDivider(reports, 't1', { t1: 150 }))).toBe('r2')
    // Advancing the watermark while the panel is open keeps the initial divider.
    expect(hookHarness.render(() => useUnreadReportDivider(reports, 't1', { t1: 500 }))).toBe('r2')
    // Re-opening (new mount) after reading shows no divider.
    hookHarness.reset()
    expect(hookHarness.render(() => useUnreadReportDivider(reports, 't1', { t1: 500 }))).toBeNull()
  })
})

describe('Report read persistence', () => {
  beforeEach(() => {
    hookHarness.reset()
    vi.useFakeTimers()
    reportsApi.markReportsRead.mockReset().mockResolvedValue(undefined)
    reportsApi.listReports.mockReset().mockResolvedValue({ items: [], lastReadAt: null })
  })

  afterEach(() => {
    vi.useRealTimers()
    hookHarness.reset()
  })

  it('updates per-task watermarks immediately and flushes only their latest values', () => {
    const render = () => hookHarness.render(() => useReportsStore('t1'))
    const store = render()
    store.markReportsRead('t1', 300)
    store.markReportsRead('t1', 400)
    store.markReportsRead('t1', 350)
    store.markReportsRead('t2', 100)
    expect(render().reportsLastReadByTask).toEqual({ t1: 400, t2: 100 })
    vi.advanceTimersByTime(249)
    expect(reportsApi.markReportsRead).not.toHaveBeenCalled()
    store.flushReportsRead()
    expect(reportsApi.markReportsRead.mock.calls).toEqual([
      ['t1', 400],
      ['t2', 100],
    ])
    vi.advanceTimersByTime(1000)
    expect(reportsApi.markReportsRead).toHaveBeenCalledTimes(2)
  })

  it('keeps progress through a late list and retries an unsaved watermark after reconnect', async () => {
    const response = Promise.withResolvers<{ items: UserReport[]; lastReadAt: number }>()
    const oldWrite = Promise.withResolvers<void>()
    reportsApi.listReports.mockReturnValueOnce(response.promise)
    reportsApi.markReportsRead.mockReturnValueOnce(oldWrite.promise)
    const render = () => hookHarness.render(() => useReportsStore('t1'))
    const store = render()
    const refresh = store.refreshReports('t1')
    store.markReportsRead('t1', 300)
    vi.advanceTimersByTime(250)
    response.resolve({ items: [report('r1', 't1', 100)], lastReadAt: 100 })
    await refresh
    expect(render().reportsLastReadByTask.t1).toBe(300)

    store.markReportsRead('t1', 400)
    store.syncReportsAfterReconnect(new Set(['t1']), 't1')
    oldWrite.reject(new Error('old endpoint'))
    await Promise.resolve()
    await Promise.resolve()
    store.flushReportsRead()
    expect(reportsApi.markReportsRead.mock.calls).toEqual([
      ['t1', 300],
      ['t1', 400],
    ])
    expect(render().reportsLastReadByTask.t1).toBe(400)
  })

  it('does not flush unseen or deleted tasks', () => {
    const store = hookHarness.render(() => useReportsStore('t1'))
    store.markReportsRead('t1', 300)
    store.pruneReportsForTasks(new Set(['t1']))
    store.flushReportsRead()
    expect(reportsApi.markReportsRead).not.toHaveBeenCalled()
  })
})

class ReportsGeometry {
  clientHeight = 380
  clientWidth = 360
  clientTop = 0
  firstElementChild = {}
  cardHeight = 220
  dividerIndex = -1
  hidden = false
  private top = 0

  constructor(public reports: UserReport[]) {}

  get scrollHeight() {
    return this.reports.length * this.cardHeight + (this.dividerIndex < 0 ? 0 : 32)
  }

  get scrollTop() {
    return this.top
  }

  set scrollTop(value: number) {
    this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight))
  }

  get dividerTop() {
    return this.dividerIndex * this.cardHeight - this.scrollTop
  }

  getBoundingClientRect() {
    return { top: 48 }
  }

  closest() {
    return this.hidden ? {} : null
  }

  querySelector() {
    return this.dividerIndex < 0
      ? null
      : { getBoundingClientRect: () => ({ top: 48 + this.dividerTop }) }
  }

  cardOffset(id: string) {
    const index = this.reports.findIndex((item) => item.id === id)
    return (
      index * this.cardHeight +
      (this.dividerIndex >= 0 && index >= this.dividerIndex ? 32 : 0) -
      this.scrollTop
    )
  }

  querySelectorAll() {
    return this.reports.map((item) => ({
      dataset: { reportId: item.id },
      getBoundingClientRect: () => {
        const top = 48 + this.cardOffset(item.id)
        return { top, bottom: top + this.cardHeight }
      },
    }))
  }

  scrollTo({ top }: { top: number }) {
    this.scrollTop = top
  }
}

describe('Reports viewport read progress', () => {
  const windowHost = Object.assign(new EventTarget(), {
    matchMedia: () => ({ matches: false }),
  })
  const documentHost = Object.assign(new EventTarget(), {
    hasFocus: vi.fn(() => true),
    visibilityState: 'visible',
  })
  const observers = new Set<() => void>()

  beforeEach(() => {
    hookHarness.reset()
    documentHost.hasFocus.mockReturnValue(true)
    documentHost.visibilityState = 'visible'
    vi.stubGlobal('window', windowHost)
    vi.stubGlobal('document', documentHost)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: () => void) {}
        observe() {
          observers.add(this.callback)
        }
        disconnect() {
          observers.delete(this.callback)
        }
      }
    )
  })

  afterEach(() => {
    hookHarness.reset()
    vi.unstubAllGlobals()
  })

  const setup = (
    reports = Array.from({ length: 7 }, (_, index) =>
      report(`r${index + 1}`, 't1', (index + 1) * 100)
    ),
    initialRead: Record<string, number | null> = { t1: 200 }
  ) => {
    let read = initialRead
    const geometry = new ReportsGeometry(reports)
    const flush = vi.fn()
    const mark = vi.fn((taskId: string, readAt: number) => {
      read = { ...read, [taskId]: readAt }
    })
    const render = (overlay = false, visible = true, viewKey = 'task:t1') =>
      hookHarness.render(() => {
        const divider = useUnreadReportDivider(geometry.reports, viewKey, read)
        const result = useReportsViewport({
          viewKey,
          visible,
          overlay,
          reports: geometry.reports,
          firstUnreadId: divider,
          lastReadByTask: read,
          onMarkRead: mark,
          onFlushRead: flush,
        })
        geometry.dividerIndex = geometry.reports.findIndex(({ id }) => id === divider)
        result.scrollRef.current = geometry as unknown as HTMLElement
        return result
      })
    return { geometry, render, mark, flush, read: () => read }
  }

  it('only marks the finished card on open, and reopens at the next unread card', () => {
    const reader = setup()
    reader.render()
    expect(reader.geometry.dividerTop).toBe(18)
    expect(reader.mark.mock.calls).toEqual([['t1', 300]])
    expect(reader.render().unreadBelow).toBe(4)
    expect(reader.geometry.dividerIndex).toBe(2)

    hookHarness.reset()
    expect(reader.flush).toHaveBeenCalledOnce()
    reader.render()
    expect(reader.geometry.dividerIndex).toBe(3)
    expect(reader.geometry.dividerTop).toBe(18)
    expect(reader.mark.mock.calls).toEqual([
      ['t1', 300],
      ['t1', 400],
    ])
    expect(reader.render().unreadBelow).toBe(3)
  })

  it('reanchors after overlay and width reflow until the reader scrolls vertically', () => {
    const reader = setup()
    const view = reader.render()
    // A horizontal trackpad gesture in a Markdown table can include a small vertical delta.
    view.handleWheel({ deltaX: 64, deltaY: 2 } as Parameters<typeof view.handleWheel>[0])
    reader.geometry.clientWidth = 780
    reader.geometry.cardHeight = 160
    reader.render(true)
    expect(reader.geometry.dividerTop).toBe(18)
    expect(reader.read()).toEqual({ t1: 400 })

    reader.geometry.clientWidth = 600
    reader.geometry.cardHeight = 184
    for (const resize of observers) resize()
    expect(reader.geometry.dividerTop).toBe(18)

    const reading = reader.render(true)
    reader.geometry.scrollTop += 72
    reading.handleScroll()
    const anchorOffset = reader.geometry.cardOffset('r3')
    expect(anchorOffset).toBeLessThan(0)
    reader.geometry.clientWidth = 360
    reader.geometry.cardHeight = 220
    reader.render()
    expect(reader.geometry.cardOffset('r3')).toBe(anchorOffset)
  })

  it('keeps the top visible report in place across continuous width drags once the reader scrolls', () => {
    const reader = setup(undefined, { t1: 700 })
    const view = reader.render()
    // Scroll up from the end so r5 is partly above the viewport top.
    reader.geometry.scrollTop += reader.geometry.cardOffset('r5') + 60
    view.handleScroll()
    const anchorOffset = reader.geometry.cardOffset('r5')
    expect(anchorOffset).toBe(-60)

    // Narrowing makes every card taller; keeping the old pixel offset (940) would show r4 on top.
    for (const [width, cardHeight] of [
      [320, 260],
      [300, 300],
      [460, 170],
      [380, 210],
    ] as const) {
      reader.geometry.clientWidth = width
      reader.geometry.cardHeight = cardHeight
      for (const resize of observers) resize()
      expect(reader.geometry.cardOffset('r5')).toBe(anchorOffset)
      expect(reader.geometry.scrollTop).toBe(4 * cardHeight + 60)
    }
  })

  it('anchors to the card being read when only a thin sliver of the previous card shows', () => {
    const reader = setup(undefined, { t1: 700 })
    const view = reader.render()
    // Leave only 10px of r4 visible above r5.
    reader.geometry.scrollTop += reader.geometry.cardOffset('r5') - 10
    view.handleScroll()
    expect(reader.geometry.cardOffset('r5')).toBe(10)

    reader.geometry.clientWidth = 300
    reader.geometry.cardHeight = 320
    for (const resize of observers) resize()
    expect(reader.geometry.cardOffset('r5')).toBe(10)
  })

  it('stays pinned to the latest report on resize while the reader is at the bottom', () => {
    const reader = setup(undefined, { t1: 700 })
    reader.render()
    reader.geometry.clientWidth = 300
    reader.geometry.cardHeight = 300
    for (const resize of observers) resize()
    expect(reader.geometry.scrollTop).toBe(
      reader.geometry.scrollHeight - reader.geometry.clientHeight
    )
  })

  it('keeps a tall card unread until the bottom enters the viewport', () => {
    const reader = setup()
    reader.geometry.cardHeight = 500
    const viewport = reader.render()
    expect(reader.mark).not.toHaveBeenCalled()
    expect(reader.render().unreadBelow).toBe(5)
    reader.geometry.scrollTop += 160
    viewport.handleScroll()
    expect(reader.mark).not.toHaveBeenCalled()
    reader.geometry.scrollTop += 3
    viewport.handleScroll()
    expect(reader.mark.mock.calls).toEqual([['t1', 300]])
  })

  it('advances each project task only through fully visible timestamp groups', () => {
    const reader = setup(
      [
        report('a1', 't1', 100),
        report('a2', 't1', 200),
        report('b1', 't2', 200),
        report('a3', 't1', 200),
        report('b2', 't2', 300),
      ],
      { t1: null, t2: null }
    )
    reader.geometry.cardHeight = 100
    reader.render()
    expect(reader.read()).toEqual({ t1: 100, t2: 200 })
    expect(reader.render().unreadBelow).toBe(2)
    // A native scrollbar or touch drag dispatches a scroll event without a wheel event.
    reader.geometry.scrollTop = 120
    reader.render().handleScroll()
    expect(reader.read()).toEqual({ t1: 200, t2: 200 })
    expect(reader.render().unreadBelow).toBe(1)
  })

  it('waits for a visible, focused panel and flushes on blur or settings', () => {
    const reader = setup()
    documentHost.hasFocus.mockReturnValue(false)
    reader.render()
    expect(reader.mark).not.toHaveBeenCalled()
    documentHost.hasFocus.mockReturnValue(true)
    reader.geometry.hidden = true
    windowHost.dispatchEvent(new Event('focus'))
    expect(reader.mark).not.toHaveBeenCalled()
    reader.geometry.hidden = false
    documentHost.visibilityState = 'hidden'
    windowHost.dispatchEvent(new Event('focus'))
    expect(reader.mark).not.toHaveBeenCalled()
    documentHost.visibilityState = 'visible'
    documentHost.dispatchEvent(new Event('visibilitychange'))
    expect(reader.mark.mock.calls).toEqual([['t1', 300]])
    windowHost.dispatchEvent(new Event('blur'))
    expect(reader.flush).toHaveBeenCalledOnce()
    reader.render(false, false)
    expect(reader.flush).toHaveBeenCalledTimes(2)
    expect(reader.mark).toHaveBeenCalledOnce()
  })

  it('keeps a new report unread below the reader, and marks through it on jumping to the end', () => {
    const reader = setup(undefined, { t1: 700 })
    const view = reader.render()
    expect(reader.geometry.scrollTop).toBe(
      reader.geometry.scrollHeight - reader.geometry.clientHeight
    )
    reader.geometry.scrollTop -= 200
    view.handleScroll()

    reader.geometry.reports = [...reader.geometry.reports, report('r8', 't1', 800)]
    reader.render()
    expect(reader.mark).not.toHaveBeenCalled()
    expect(reader.render().unreadBelow).toBe(1)
    const jumping = reader.render()
    jumping.scrollToBottom()
    jumping.handleScroll()
    expect(reader.mark.mock.calls).toEqual([['t1', 800]])
    expect(reader.render().unreadBelow).toBe(0)
  })
})

it('keeps Chat unread until its last message is at the actual viewport edge', () => {
  hookHarness.reset()
  reportsApi.markNodeRead.mockClear()
  const windowHost = new EventTarget()
  const documentHost = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    hasFocus: () => true,
  })
  vi.stubGlobal('window', windowHost)
  vi.stubGlobal('document', documentHost)
  const node = { id: 'n-read', task_id: 't1', unread_count: 1 } as AgentNode
  const scroll = createStickToBottomController()
  try {
    hookHarness.render(() => useAutoMarkRead(node, 'chat'))
    for (const distance of [47, 25, 5]) {
      const { atBottom } = scroll.snapshot({
        scrollTop: 600 - distance,
        scrollHeight: 1000,
        clientHeight: 400,
      })
      setReadSurface(node.id, 'chat', atBottom)
    }
    expect(reportsApi.markNodeRead).not.toHaveBeenCalled()
    const { atBottom } = scroll.snapshot({
      scrollTop: 599.5,
      scrollHeight: 1000,
      clientHeight: 400,
    })
    setReadSurface(node.id, 'chat', atBottom)
    expect(reportsApi.markNodeRead.mock.calls).toEqual([['t1', 'n-read']])
  } finally {
    hookHarness.reset()
    clearReadSurface(node.id, 'chat')
    vi.unstubAllGlobals()
  }
})

it('keeps the current Chat row in place when a history page prepends during live output', () => {
  hookHarness.reset()
  let rowTop = -8
  const row = { getBoundingClientRect: () => ({ top: rowTop, bottom: rowTop + 35 }) }
  const scroller = {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 400,
    contains: (candidate: unknown) => candidate === row,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [row],
  }
  const onLoadEarlier = vi.fn()
  const render = (loadingMore: boolean) =>
    hookHarness.render(() => {
      const chat = useChatStickToBottom({
        nodeId: 'n-scroll',
        items: [],
        echoes: [],
        fallbackScreen: null,
        readable: true,
        loading: false,
        turnActive: false,
        hasMore: true,
        loadingMore,
        onLoadEarlier,
      })
      chat.scrollRef.current = scroller as unknown as HTMLDivElement
      return chat.scrollerProps
    })
  const props = render(false)
  const event = { currentTarget: scroller } as unknown as Parameters<typeof props.onScroll>[0]
  props.onScroll(event)
  scroller.scrollTop = 40
  props.onScroll(event)
  expect(onLoadEarlier).toHaveBeenCalledOnce()

  scroller.scrollHeight += 60
  render(true)
  expect(scroller.scrollTop).toBe(40)

  rowTop += 180
  scroller.scrollHeight += 180
  render(false)
  expect(scroller.scrollTop).toBe(220)
  clearReadSurface('n-scroll', 'chat')
})
