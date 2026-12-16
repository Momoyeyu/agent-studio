import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  useReportsAutoScroll,
  useUnreadReportDivider,
} from '../../src/renderer/src/hooks/useReportsPanelData.ts'
import {
  findFirstUnreadReportId,
  hasWorkspaceScopeChanged,
  type UserReport,
} from '../../src/renderer/src/reports-types.ts'

const hookHarness = vi.hoisted(() => {
  const refs: Array<{ current: unknown }> = []
  const states: unknown[] = []
  const effects: Array<{ deps?: unknown[] }> = []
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
    useLayoutEffect(effect: () => void, deps?: unknown[]) {
      const index = effectIndex++
      const prev = effects[index]
      if (prev && !changed(prev.deps, deps)) return
      pending.push(() => {
        effects[index] = { deps }
        effect()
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
  useRef: hookHarness.useRef,
  useState: hookHarness.useState,
}))

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const REPORTS_PANEL_TSX = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/components/ReportsPanel.tsx'),
  'utf8'
)
const WORKSPACE_PANELS_TS = readFileSync(
  join(REPO_ROOT, 'src/renderer/src/hooks/useWorkspacePanels.ts'),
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

describe('findFirstUnreadReportId', () => {
  const reports = [report('r1', 't1', 100), report('r2', 't1', 200), report('r3', 't2', 300)]

  it('returns the first report newer than the per-task read watermark', () => {
    expect(findFirstUnreadReportId(reports, { t1: 150, t2: 300 })).toBe('r2')
    expect(findFirstUnreadReportId(reports, { t1: 200, t2: 250 })).toBe('r3')
  })

  it('treats never-read tasks as all unread and returns null when everything is read', () => {
    expect(findFirstUnreadReportId(reports, {})).toBe('r1')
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

  it('wires task/project switches in useWorkspacePanels to collapse the reports panel', () => {
    expect(WORKSPACE_PANELS_TS).toContain('hasWorkspaceScopeChanged')
    expect(WORKSPACE_PANELS_TS).toContain('collapseReportsPanel()')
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
