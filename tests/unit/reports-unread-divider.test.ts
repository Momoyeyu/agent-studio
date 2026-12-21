import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatStickToBottom } from '../../src/renderer/src/components/chat/use-chat-stick-to-bottom.ts'
import { useAutoMarkRead } from '../../src/renderer/src/hooks/useAutoMarkRead.ts'
import {
  useReportsAutoScroll,
  useUnreadReportDivider,
} from '../../src/renderer/src/hooks/useReportsPanelData.ts'
import { useReportsSync } from '../../src/renderer/src/hooks/useReportsSync.ts'
import { useWorkspacePanels } from '../../src/renderer/src/hooks/useWorkspacePanels.ts'
import { clearReadSurface, setReadSurface } from '../../src/renderer/src/read-state.ts'
import {
  findFirstUnreadReportId,
  hasWorkspaceScopeChanged,
  type UserReport,
} from '../../src/renderer/src/reports-types.ts'
import { useReportsStore } from '../../src/renderer/src/store-reports.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const reportsApi = vi.hoisted(() => ({
  listReports: vi.fn(),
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

const makeScrollContainer = (withDivider: boolean) => {
  const scrollTo = vi.fn()
  const scrollIntoView = vi.fn()
  const divider = { scrollIntoView }
  return {
    scrollTo,
    scrollIntoView,
    element: {
      scrollHeight: 1200,
      scrollTop: 0,
      clientHeight: 400,
      scrollTo,
      querySelector: (selector: string) =>
        withDivider && selector === '[data-reports-unread-divider="true"]' ? divider : null,
    },
  }
}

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
  const markReportsRead = vi.fn(async () => undefined)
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

  it('reads the project only when visible and focused, including after returning from settings', () => {
    const reportsByTask = { t1: [report('r1', 't1', 100)], t2: [report('r2', 't2', 150)] }
    const render = (settingsOpen: boolean, reports: typeof reportsByTask) =>
      hookHarness.render(() =>
        useReportsSync({
          taskId: 't1',
          scope: 'project',
          projectTaskIds: reportTasks,
          panelVisible: !settingsOpen,
          reportsByTask: reports,
          reportsLastReadByTask: watermarks,
          refreshReports,
          markReportsRead,
        })
      )
    render(true, reportsByTask)
    expect(markReportsRead).not.toHaveBeenCalled()
    documentHost.hasFocus.mockReturnValue(false)
    render(false, reportsByTask)
    expect(markReportsRead).not.toHaveBeenCalled()

    documentHost.hasFocus.mockReturnValue(true)
    windowHost.dispatchEvent(new Event('focus'))
    expect(markReportsRead.mock.calls).toEqual([['t1'], ['t2']])

    markReportsRead.mockClear()
    render(true, { ...reportsByTask, t2: [report('r3', 't2', 300)] })
    windowHost.dispatchEvent(new Event('focus'))
    expect(markReportsRead).not.toHaveBeenCalled()
  })

  it('collapses before a newly selected task or project can mark its reports read', () => {
    const render = (projectId: string, taskId: string, hasReport: boolean) =>
      hookHarness.render(() => {
        const panels = useWorkspacePanels(toast, projectId, taskId, watermarks)
        useReportsSync({
          taskId,
          scope: panels.reportsScope,
          projectTaskIds: reportTasks,
          panelVisible: panels.reportsPanelOpen,
          reportsByTask: { [taskId]: hasReport ? [report('r', taskId, 100)] : [] },
          reportsLastReadByTask: watermarks,
          refreshReports,
          markReportsRead,
        })
        return panels
      })
    expect(render('p1', 't1', false).reportsPanelOpen).toBe(true)
    const changedTask = render('p1', 't2', true)
    expect(changedTask.reportsPanelOpen).toBe(false)
    expect(markReportsRead).not.toHaveBeenCalled()
    changedTask.setReportsPanelOpen(true)
    expect(render('p1', 't2', true).reportsPanelOpen).toBe(true)
    expect(markReportsRead).toHaveBeenLastCalledWith('t2')

    markReportsRead.mockClear()
    expect(render('p2', 't1', true).reportsPanelOpen).toBe(false)
    expect(markReportsRead).not.toHaveBeenCalled()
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

describe('ReportsPanel header actions', () => {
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
    // Opening the panel while focused immediately marks reports read.
    expect(hookHarness.render(() => useUnreadReportDivider(reports, 't1', { t1: 500 }))).toBe('r2')
    // Re-opening (new mount) after reading shows no divider.
    hookHarness.reset()
    expect(hookHarness.render(() => useUnreadReportDivider(reports, 't1', { t1: 500 }))).toBeNull()
  })
})

describe('useReportsAutoScroll unread positioning', () => {
  beforeEach(() => {
    hookHarness.reset()
    vi.stubGlobal('HTMLElement', class {})
  })

  // React attaches refs before useLayoutEffect runs; mirror that order in the harness.
  const renderScroll = (element: unknown, lastReportKey: string, unreadId: string | null) =>
    hookHarness.render(() => {
      const result = useReportsAutoScroll('t1', false, lastReportKey, unreadId)
      result.scrollRef.current = element as HTMLDivElement | null
      return result
    })

  it('scrolls the unread divider into view once on open instead of jumping to the bottom', () => {
    const target = makeScrollContainer(true)
    Object.setPrototypeOf(
      target.element.querySelector('[data-reports-unread-divider="true"]'),
      new HTMLElement()
    )

    renderScroll(target.element, 'r3:300', 'r2')

    expect(target.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
    expect(target.scrollTo).not.toHaveBeenCalled()

    // A new report arriving while the panel stays open must not re-scroll to the divider.
    renderScroll(target.element, 'r4:400', 'r2')
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('scrolls to the bottom when all reports were already read', () => {
    const target = makeScrollContainer(false)
    renderScroll(target.element, 'r3:300', null)

    expect(target.scrollIntoView).not.toHaveBeenCalled()
    expect(target.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'auto' })
  })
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
