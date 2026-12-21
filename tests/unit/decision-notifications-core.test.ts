import { describe, expect, it, vi } from 'vitest'
import type { BadgePresentation } from '../../src/shared/notifications/badge-presentation.ts'
import { DecisionNotificationsCore } from '../../src/shared/notifications/decision-notifications-core.ts'
import type { NotificationTimers } from '../../src/shared/notifications/ports.ts'
import type {
  AgentNode,
  NodeInteractionState,
  NotificationNavigatePayload,
  Project,
  StudioSnapshot,
  Task,
  UserReport,
} from '../../src/shared/types.ts'
import { DEFAULT_UI_SETTINGS, type UiSettings } from '../../src/shared/ui-settings.ts'

const T0 = 1_800_000_000_000

const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

const createFakeClock = () => {
  let current = T0
  let seq = 0
  const queue = new Map<number, { at: number; fn: () => void }>()
  const timers: NotificationTimers = {
    setTimeout: (fn, delayMs) => {
      seq += 1
      queue.set(seq, { at: current + Math.max(0, delayMs), fn })
      return seq
    },
    clearTimeout: (handle) => {
      queue.delete(handle as number)
    },
  }
  const advance = async (ms: number) => {
    const target = current + ms
    for (;;) {
      let nextId: number | null = null
      let nextAt = Number.POSITIVE_INFINITY
      for (const [id, item] of queue) {
        if (item.at <= target && item.at < nextAt) {
          nextAt = item.at
          nextId = id
        }
      }
      if (nextId === null) break
      const item = queue.get(nextId)
      queue.delete(nextId)
      current = Math.max(current, nextAt)
      item?.fn()
      await flushMicrotasks()
    }
    current = target
    await flushMicrotasks()
  }
  return { timers, now: () => current, advance, pendingTimers: () => queue.size }
}

const makeSnapshot = (): StudioSnapshot =>
  ({
    projects: [{ id: 'p1', name: 'Synthetic Project', root_dir: '/synthetic/p1' } as Project],
    tasks: [{ id: 't1', project_id: 'p1', name: 'Synthetic Task', root_node_id: 'root' } as Task],
    nodes: [
      {
        id: 'root',
        task_id: 't1',
        parent_id: null,
        name: 'Root',
        role: 'leader',
        status: 'running',
        unread_count: 0,
      } as AgentNode,
      {
        id: 'worker',
        task_id: 't1',
        parent_id: 'root',
        name: 'Worker',
        role: 'worker',
        status: 'running',
        unread_count: 0,
      } as AgentNode,
    ],
    presets: [],
    interactions: [],
  }) as unknown as StudioSnapshot

const makeInteraction = (
  nodeId: string,
  overrides: Partial<NodeInteractionState> = {}
): NodeInteractionState => ({
  id: `ix-${nodeId}-${overrides.updated_at ?? T0}`,
  task_id: 't1',
  node_id: nodeId,
  kind: 'permission',
  label: 'Allow synthetic command',
  excerpt: 'Allow?',
  detected_at: T0,
  updated_at: T0,
  notified_parent_at: null,
  escalated_to_user: false,
  escalation_note: null,
  ...overrides,
})

const setup = async (
  options: {
    platform?: 'darwin' | 'win32'
    settings?: Partial<UiSettings>
    snapshot?: StudioSnapshot
  } = {}
) => {
  const clock = createFakeClock()
  let unfocused = true
  let settings: UiSettings = { ...DEFAULT_UI_SETTINGS, ...options.settings }
  const sent: Array<{
    title: string
    body: string
    click: () => void
    fallback?: NotificationNavigatePayload
  }> = []
  const badges: BadgePresentation[] = []
  const navigations: Array<NotificationNavigatePayload | null> = []
  const resetChrome = vi.fn()
  const core = new DecisionNotificationsCore({
    platform: options.platform ?? 'darwin',
    getSnapshot: async () => options.snapshot ?? makeSnapshot(),
    getUiSettings: async () => settings,
    listReports: async () => ({ items: [] }),
    isUnfocused: () => unfocused,
    showNotification: (content, click, fallback) => sent.push({ ...content, click, fallback }),
    presentBadge: (presentation) => badges.push(presentation),
    resetBadgePresentation: resetChrome,
    onNavigate: (target) => navigations.push(target),
    now: clock.now,
    timers: clock.timers,
  })
  await core.start()
  return {
    core,
    clock,
    sent,
    badges,
    navigations,
    resetChrome,
    setUnfocused: (value: boolean) => {
      unfocused = value
    },
    setSettings: (next: UiSettings) => {
      settings = next
    },
  }
}

describe('DecisionNotificationsCore (pure TS + injected clock/timers)', () => {
  it('waits 15s grace for a worker with a living parent, then coalesces 3s before notifying', async () => {
    const h = await setup()
    h.core.handleEvent({ type: 'interaction', interaction: makeInteraction('worker') })
    expect(h.badges.at(-1)?.badgeText).toBe('')
    await h.clock.advance(14_999)
    expect(h.badges.at(-1)?.badgeText).toBe('')
    await h.clock.advance(1)
    expect(h.badges.at(-1)?.badgeText).toBe('1')
    expect(h.badges.at(-1)?.bounce).toBe(true)
    expect(h.sent).toHaveLength(0)
    await h.clock.advance(2_999)
    expect(h.sent).toHaveLength(0)
    await h.clock.advance(1)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.title).toBe('需要你的决策')
    h.core.dispose()
    expect(h.clock.pendingTimers()).toBe(0)
  })

  it('navigates at click time to the newest still-active decision, skipping cleared ones', async () => {
    const h = await setup()
    h.core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    h.core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('worker', { escalated_to_user: true }),
    })
    await h.clock.advance(3_000)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.title).toBe('2 个 Agent 需要你决策')

    h.core.handleEvent({ type: 'interaction_cleared', node_id: 'worker', task_id: 't1' })
    h.sent[0]?.click()
    expect(h.navigations).toEqual([{ project_id: 'p1', task_id: 't1', node_id: 'root' }])
    h.core.dispose()
  })

  it.each(['projects', 'tasks'])('preserves badges and clicks on %s updates', async (kind) => {
    const snap = makeSnapshot()
    const firstProject = snap.projects[0]!
    const secondProject = { ...firstProject, id: 'p2', root_dir: '/synthetic/p2' }
    const secondTask = { ...snap.tasks[0]!, id: 't2', project_id: 'p2', root_node_id: 'other' }
    snap.projects.push(secondProject)
    snap.tasks.push(secondTask)
    snap.nodes.push({ ...snap.nodes[0]!, id: 'other', task_id: 't2', name: 'Other' })
    const h = await setup({ snapshot: snap })
    try {
      // Metadata can arrive independently of nodes. A new decision must already be recognized.
      h.core.handleEvent({
        type: 'projects',
        projects: [{ ...firstProject, name: 'Renamed project' }, secondProject],
      })
      h.core.handleEvent({
        type: 'tasks',
        project_id: 'p2',
        tasks: [{ ...secondTask, name: 'Renamed task' }],
      })
      h.core.handleEvent({ type: 'interaction', interaction: makeInteraction('root') })
      expect(h.badges.at(-1)?.badgeText).toBe('1')
      await h.clock.advance(100)
      h.core.handleEvent({
        type: 'interaction',
        interaction: makeInteraction('other', { task_id: 't2' }),
      })
      expect(h.badges.at(-1)?.badgeText).toBe('2')
      h.core.handleEvent({
        type: 'projects',
        projects: [...snap.projects, { ...secondProject, id: 'p3', root_dir: '/synthetic/p3' }],
      })
      expect(h.badges.at(-1)?.badgeText).toBe('2')
      h.core.handleEvent({
        type: 'tasks',
        project_id: 'p2',
        tasks: [secondTask, { ...secondTask, id: 't3' }],
      })
      expect(h.badges.at(-1)?.badgeText).toBe('2')
      await h.clock.advance(2_900)
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]?.title).toBe('2 个 Agent 需要你决策')
      expect(h.sent[0]?.fallback).toEqual({ project_id: 'p2', task_id: 't2', node_id: 'other' })

      h.core.handleEvent({ type: 'interaction_cleared', node_id: 'other', task_id: 't2' })
      if (kind === 'projects') {
        h.core.handleEvent({ type: 'projects', projects: [firstProject] })
        h.core.handleEvent({ type: 'tasks', project_id: 'p2', tasks: [] })
      } else {
        h.core.handleEvent({ type: 'tasks', project_id: 'p2', tasks: [] })
      }
      expect(h.badges.at(-1)?.badgeText).toBe('1')
      h.sent[0]?.click()
      expect(h.navigations).toEqual([{ project_id: 'p1', task_id: 't1', node_id: 'root' }])
      await h.clock.advance(3_000)
      expect(h.sent).toHaveLength(1)
    } finally {
      h.core.dispose()
    }
  })

  it('cancels a pending batch on focus or when desktop_notifications is turned off', async () => {
    const h = await setup()
    h.core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    await h.clock.advance(1_000)
    h.setUnfocused(false)
    h.core.handleWindowFocus(true)
    await h.clock.advance(5_000)
    expect(h.sent).toHaveLength(0)

    h.setUnfocused(true)
    h.core.handleWindowFocus(false)
    h.core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('worker', { escalated_to_user: true, updated_at: T0 + 10_000 }),
    })
    await h.clock.advance(1_000)
    h.core.updateUiSettings({ ...DEFAULT_UI_SETTINGS, desktop_notifications: false })
    await h.clock.advance(5_000)
    expect(h.sent).toHaveLength(0)
    h.core.dispose()
  })

  it('recomputes badges on settings change, window chrome refresh, and Windows flash rules', async () => {
    const mac = await setup()
    mac.core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    expect(mac.badges.at(-1)?.title).toBe('(1) Agent Studio')
    mac.core.updateUiSettings({ ...DEFAULT_UI_SETTINGS, dock_badge: false })
    expect(mac.badges.at(-1)).toMatchObject({ badgeText: '', title: 'Agent Studio' })
    mac.core.refreshWindowChrome()
    expect(mac.resetChrome).toHaveBeenCalledTimes(1)
    mac.core.dispose()

    const win = await setup({ platform: 'win32' })
    win.core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    expect(win.badges.at(-1)?.flash).toBe(true)
    win.setUnfocused(false)
    win.core.handleWindowFocus(true)
    expect(win.badges.at(-1)?.flash).toBe(false)
    win.core.dispose()
  })

  it('coalesces reports and lets a decision supersede a pending report for the same node', async () => {
    const h = await setup({ settings: { notify_on_user_report: true } })
    const report: UserReport = {
      id: 'r1',
      task_id: 't1',
      node_id: 'worker',
      node_name: 'Worker',
      preset_id: null,
      emoji: null,
      title: 'Synthetic report',
      body: 'done',
      created_at: T0 + 100,
      node_role: 'worker',
    }
    const coreWithReports = new DecisionNotificationsCore({
      platform: 'darwin',
      getSnapshot: async () => makeSnapshot(),
      getUiSettings: async () => ({ ...DEFAULT_UI_SETTINGS, notify_on_user_report: true }),
      listReports: async () => ({ items: [report] }),
      isUnfocused: () => true,
      showNotification: (content, click, fallback) => h.sent.push({ ...content, click, fallback }),
      presentBadge: () => undefined,
      onNavigate: (target) => h.navigations.push(target),
      now: h.clock.now,
      timers: h.clock.timers,
    })
    await coreWithReports.start()
    coreWithReports.handleEvent({ type: 'reports', task_id: 't1' })
    await flushMicrotasks()
    coreWithReports.handleEvent({ type: 'reports', task_id: 't1' })
    await flushMicrotasks()
    coreWithReports.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('worker', { escalated_to_user: true }),
    })
    await h.clock.advance(3_000)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]?.title).toBe('需要你的决策')
    expect(h.sent[0]?.fallback).toEqual({ project_id: 'p1', task_id: 't1', node_id: 'worker' })
    coreWithReports.dispose()
    h.core.dispose()
  })

  it('keeps report notifications off by default and ignores stale reports when enabled', async () => {
    const makeReport = (id: string, created_at: number): UserReport => ({
      id,
      task_id: 't1',
      node_id: 'worker',
      node_name: 'Worker',
      preset_id: null,
      emoji: null,
      title: `Synthetic ${id}`,
      body: 'done',
      created_at,
      node_role: 'worker',
    })
    const runReports = async (notifyOnUserReport: boolean, items: UserReport[]) => {
      const clock = createFakeClock()
      const titles: string[] = []
      const core = new DecisionNotificationsCore({
        platform: 'darwin',
        getSnapshot: async () => makeSnapshot(),
        getUiSettings: async () => ({
          ...DEFAULT_UI_SETTINGS,
          notify_on_user_report: notifyOnUserReport,
        }),
        listReports: async () => ({ items }),
        isUnfocused: () => true,
        showNotification: (content) => titles.push(content.title),
        presentBadge: () => undefined,
        onNavigate: () => undefined,
        now: clock.now,
        timers: clock.timers,
      })
      await core.start()
      core.handleEvent({ type: 'reports', task_id: 't1' })
      await flushMicrotasks()
      await clock.advance(3_000)
      core.dispose()
      return titles
    }

    expect(await runReports(false, [makeReport('r-fresh', T0 + 100)])).toEqual([])
    expect(await runReports(true, [makeReport('r-stale', T0 - 60_000)])).toEqual([])
    expect(await runReports(true, [makeReport('r-fresh', T0 + 100)])).toEqual(['新的关键汇报'])
  })

  it('passes the highest-priority item as fallbackTarget while live clicks still re-pick lazily', async () => {
    const report: UserReport = {
      id: 'r-newer',
      task_id: 't1',
      node_id: 'worker',
      node_name: 'Worker',
      preset_id: null,
      emoji: null,
      title: 'Synthetic newer report',
      body: 'done',
      created_at: T0 + 500,
      node_role: 'worker',
    }
    const clock = createFakeClock()
    const sent: Array<{ click: () => void; fallback?: NotificationNavigatePayload }> = []
    const navigations: Array<NotificationNavigatePayload | null> = []
    const core = new DecisionNotificationsCore({
      platform: 'darwin',
      getSnapshot: async () => makeSnapshot(),
      getUiSettings: async () => ({ ...DEFAULT_UI_SETTINGS, notify_on_user_report: true }),
      listReports: async () => ({ items: [report] }),
      isUnfocused: () => true,
      showNotification: (_content, click, fallback) => sent.push({ click, fallback }),
      presentBadge: () => undefined,
      onNavigate: (target) => navigations.push(target),
      now: clock.now,
      timers: clock.timers,
    })
    await core.start()

    // Decision on `root` arrives first, newer report on `worker` second: fallback prefers the decision.
    core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    core.handleEvent({ type: 'reports', task_id: 't1' })
    await flushMicrotasks()
    await clock.advance(3_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.fallback).toEqual({ project_id: 'p1', task_id: 't1', node_id: 'root' })

    // If `root` is resolved before the click, the live click re-picks the still-relevant report.
    core.handleEvent({ type: 'interaction_cleared', node_id: 'root', task_id: 't1' })
    sent[0]?.click()
    expect(navigations).toEqual([{ project_id: 'p1', task_id: 't1', node_id: 'worker' }])
    core.dispose()

    // Report-only batch: fallback is the newest report's node.
    const reportOnlyClock = createFakeClock()
    const reportOnly: Array<{ fallback?: NotificationNavigatePayload }> = []
    const coreReports = new DecisionNotificationsCore({
      platform: 'darwin',
      getSnapshot: async () => makeSnapshot(),
      getUiSettings: async () => ({ ...DEFAULT_UI_SETTINGS, notify_on_user_report: true }),
      listReports: async () => ({ items: [report] }),
      isUnfocused: () => true,
      showNotification: (_content, _click, fallback) => reportOnly.push({ fallback }),
      presentBadge: () => undefined,
      onNavigate: () => undefined,
      now: reportOnlyClock.now,
      timers: reportOnlyClock.timers,
    })
    await coreReports.start()
    coreReports.handleEvent({ type: 'reports', task_id: 't1' })
    await flushMicrotasks()
    await reportOnlyClock.advance(3_000)
    expect(reportOnly).toEqual([
      { fallback: { project_id: 'p1', task_id: 't1', node_id: 'worker' } },
    ])
    coreReports.dispose()
  })

  it('caps pre-hydration buffered events when maxBufferedEvents is set (oldest dropped)', async () => {
    const clock = createFakeClock()
    let allowSnapshot = false
    const badges: BadgePresentation[] = []
    const core = new DecisionNotificationsCore({
      platform: 'darwin',
      getSnapshot: async () => {
        if (!allowSnapshot) throw new Error('synthetic offline')
        return makeSnapshot()
      },
      getUiSettings: async () => ({ ...DEFAULT_UI_SETTINGS }),
      listReports: async () => ({ items: [] }),
      isUnfocused: () => false,
      showNotification: () => undefined,
      presentBadge: (presentation) => badges.push(presentation),
      onNavigate: () => undefined,
      now: clock.now,
      timers: clock.timers,
      maxBufferedEvents: 2,
    })
    await core.start()
    expect(core.isHydrated).toBe(false)
    core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { id: 'ix-1', escalated_to_user: true }),
    })
    core.handleEvent({ type: 'interaction_cleared', node_id: 'root', task_id: 't1' })
    core.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('worker', { id: 'ix-3', escalated_to_user: true }),
    })
    allowSnapshot = true
    await core.rehydrate()
    expect(core.isHydrated).toBe(true)
    // 'ix-1' was dropped, so only the clear + worker interaction replay: count ends at 1 (worker).
    expect(badges.at(-1)?.badgeText).toBe('1')
    core.dispose()
  })

  it('notifies and navigates with project_id null for unassigned tasks across project updates', async () => {
    const snap = makeSnapshot()
    snap.projects = []
    snap.tasks = [{ ...snap.tasks[0]!, project_id: null }]
    const h = await setup({ snapshot: snap })
    try {
      h.core.handleEvent({
        type: 'interaction',
        interaction: makeInteraction('root', { escalated_to_user: true }),
      })
      expect(h.badges.at(-1)?.badgeText).toBe('1')
      expect(h.badges.at(-1)?.bounce).toBe(true)

      h.core.handleEvent({
        type: 'projects',
        projects: [{ id: 'p1', name: 'Synthetic Project', root_dir: '/synthetic/p1' } as Project],
      })
      expect(h.badges.at(-1)?.badgeText).toBe('1')
      expect(h.badges.at(-1)?.bounce).toBe(false)

      await h.clock.advance(3_000)
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]?.fallback).toEqual({ project_id: null, task_id: 't1', node_id: 'root' })
      h.sent[0]?.click()
      expect(h.navigations).toEqual([{ project_id: null, task_id: 't1', node_id: 'root' }])
    } finally {
      h.core.dispose()
    }
  })

  it('keeps badge stable and refreshes navigation project_id when a task moves mid-coalesce', async () => {
    const h = await setup()
    try {
      h.core.handleEvent({
        type: 'interaction',
        interaction: makeInteraction('root', { escalated_to_user: true }),
      })
      await h.clock.advance(1_000)

      const task = makeSnapshot().tasks[0]!
      // The destination bucket arrives before the source bucket.
      h.core.handleEvent({
        type: 'tasks',
        project_id: null,
        tasks: [{ ...task, project_id: null }],
      })
      expect(h.badges.at(-1)?.badgeText).toBe('1')
      h.core.handleEvent({ type: 'tasks', project_id: 'p1', tasks: [] })
      expect(h.badges.at(-1)?.badgeText).toBe('1')
      expect(h.badges.every((badge) => badge.badgeText === '' || badge.badgeText === '1')).toBe(
        true
      )
      expect(h.badges.filter((badge) => badge.bounce)).toHaveLength(1)

      await h.clock.advance(2_000)
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]?.fallback).toEqual({ project_id: null, task_id: 't1', node_id: 'root' })
      h.sent[0]?.click()
      expect(h.navigations).toEqual([{ project_id: null, task_id: 't1', node_id: 'root' }])

      await h.clock.advance(5_000)
      expect(h.sent).toHaveLength(1)
    } finally {
      h.core.dispose()
    }
  })

  it('preserves grace timers and navigates to unassigned when project deletion keeps tasks', async () => {
    const h = await setup()
    try {
      h.core.handleEvent({ type: 'interaction', interaction: makeInteraction('worker') })
      await h.clock.advance(5_000)

      const task = makeSnapshot().tasks[0]!
      h.core.handleEvent({
        type: 'tasks',
        project_id: null,
        tasks: [{ ...task, project_id: null }],
      })
      h.core.handleEvent({ type: 'tasks', project_id: 'p1', tasks: [] })
      h.core.handleEvent({ type: 'projects', projects: [] })
      expect(h.badges.at(-1)?.badgeText).toBe('')

      await h.clock.advance(9_999)
      expect(h.badges.at(-1)?.badgeText).toBe('')
      await h.clock.advance(1)
      expect(h.badges.at(-1)?.badgeText).toBe('1')

      await h.clock.advance(3_000)
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]?.fallback).toEqual({ project_id: null, task_id: 't1', node_id: 'worker' })
      h.sent[0]?.click()
      expect(h.navigations).toEqual([{ project_id: null, task_id: 't1', node_id: 'worker' }])
    } finally {
      h.core.dispose()
    }
  })

  it('includes project_id null in report notifications for unassigned tasks', async () => {
    const snap = makeSnapshot()
    snap.projects = []
    snap.tasks = [{ ...snap.tasks[0]!, project_id: null }]
    const report: UserReport = {
      id: 'r-solo',
      task_id: 't1',
      node_id: 'worker',
      node_name: 'Worker',
      preset_id: null,
      emoji: null,
      title: 'Unassigned report',
      body: 'done',
      created_at: T0 + 100,
      node_role: 'worker',
    }
    const clock = createFakeClock()
    const sent: Array<{ fallback?: NotificationNavigatePayload }> = []
    const navigations: Array<NotificationNavigatePayload | null> = []
    let clickNotification: (() => void) | undefined
    const core = new DecisionNotificationsCore({
      platform: 'darwin',
      getSnapshot: async () => snap,
      getUiSettings: async () => ({ ...DEFAULT_UI_SETTINGS, notify_on_user_report: true }),
      listReports: async () => ({ items: [report] }),
      isUnfocused: () => true,
      showNotification: (_content, click, fallback) => {
        clickNotification = click
        sent.push({ fallback })
      },
      presentBadge: () => undefined,
      onNavigate: (target) => navigations.push(target),
      now: clock.now,
      timers: clock.timers,
    })
    await core.start()
    core.handleEvent({ type: 'reports', task_id: 't1' })
    await flushMicrotasks()
    await clock.advance(3_000)
    expect(sent).toEqual([{ fallback: { project_id: null, task_id: 't1', node_id: 'worker' } }])
    clickNotification?.()
    expect(navigations).toEqual([{ project_id: null, task_id: 't1', node_id: 'worker' }])
    core.dispose()
  })
})
