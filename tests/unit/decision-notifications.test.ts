import type { BaseWindow, WebContentsView } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BadgePresentation } from '../../src/main/badge-presenter.ts'
import { DecisionNotificationsController } from '../../src/main/decision-notifications.ts'
import {
  DecisionAttentionTracker,
  LIVING_PARENT_GRACE_MS,
} from '../../src/shared/decision-attention.ts'
import { IPC } from '../../src/shared/ipc.ts'
import type {
  AgentNode,
  NodeInteractionKind,
  NodeInteractionState,
  Project,
  StudioEvent,
  StudioSnapshot,
  Task,
  UserReport,
} from '../../src/shared/types.ts'
import { DEFAULT_UI_SETTINGS, type UiSettings } from '../../src/shared/ui-settings.ts'

vi.mock('electron', () => ({
  app: { setBadgeCount: vi.fn(), dock: { setBadge: vi.fn(), bounce: vi.fn() } },
  Notification: Object.assign(vi.fn(), { isSupported: () => false }),
}))

const T0 = 1_800_000_000_000

const makeProject = (id = 'p1'): Project =>
  ({ id, name: `Project ${id}`, root_dir: `/repo/${id}` }) as Project

const makeTask = (id = 't1', projectId = 'p1'): Task =>
  ({ id, project_id: projectId, name: `Task ${id}`, root_node_id: 'root' }) as Task

const makeNode = (
  id: string,
  parentId: string | null,
  status: AgentNode['status'] = 'running',
  taskId = 't1'
): AgentNode =>
  ({
    id,
    task_id: taskId,
    parent_id: parentId,
    name: id,
    role: parentId ? 'worker' : 'leader',
    status,
    unread_count: 0,
  }) as AgentNode

const makeInteraction = (
  nodeId: string,
  overrides: Partial<NodeInteractionState> = {},
  kind: NodeInteractionKind = 'permission'
): NodeInteractionState => ({
  id: `ix-${nodeId}`,
  task_id: 't1',
  node_id: nodeId,
  kind,
  label: '允许执行 Bash 命令',
  excerpt: 'Allow Bash?',
  detected_at: T0,
  updated_at: T0,
  notified_parent_at: null,
  escalated_to_user: false,
  escalation_note: null,
  ...overrides,
})

const baseSnapshot = (): StudioSnapshot =>
  ({
    projects: [makeProject()],
    tasks: [makeTask()],
    nodes: [makeNode('root', null), makeNode('worker', 'root')],
    presets: [],
    handoffs: {},
    interactions: [],
  }) as unknown as StudioSnapshot

describe('DecisionAttentionTracker', () => {
  it('applies 15s grace with a living parent, immediate for root or dead parent', () => {
    const tracker = new DecisionAttentionTracker()
    tracker.hydrate(baseSnapshot(), T0)

    tracker.applyEvent({ type: 'interaction', interaction: makeInteraction('worker') }, T0)
    const rootResult = tracker.applyEvent(
      { type: 'interaction', interaction: makeInteraction('root', {}, 'question') },
      T0
    )
    expect(rootResult?.count).toBe(1)
    expect(rootResult?.newlyAttention.map((i) => i.node_id)).toEqual(['root'])
    expect(rootResult?.nextDueAt).toBe(T0 + LIVING_PARENT_GRACE_MS)

    const early = tracker.tick(T0 + LIVING_PARENT_GRACE_MS - 1)
    expect(early.newlyAttention).toHaveLength(0)
    const due = tracker.tick(T0 + LIVING_PARENT_GRACE_MS)
    expect(due.count).toBe(2)
    expect(due.newlyAttention.map((i) => i.node_id)).toEqual(['worker'])
  })

  it('treats a worker whose parent exited as immediately needing attention', () => {
    const tracker = new DecisionAttentionTracker()
    const snap = baseSnapshot()
    snap.nodes = [makeNode('root', null, 'exited'), makeNode('worker', 'root')]
    tracker.hydrate(snap, T0)
    const result = tracker.applyEvent(
      { type: 'interaction', interaction: makeInteraction('worker', {}, 'login') },
      T0
    )
    expect(result?.newlyAttention.map((i) => i.node_id)).toEqual(['worker'])
  })

  it('ignores non-blocking kinds and handled prompts within grace', () => {
    const tracker = new DecisionAttentionTracker()
    tracker.hydrate(baseSnapshot(), T0)
    tracker.applyEvent(
      { type: 'interaction', interaction: makeInteraction('root', {}, 'modal') },
      T0
    )
    expect(tracker.count).toBe(0)

    tracker.applyEvent({ type: 'interaction', interaction: makeInteraction('worker') }, T0)
    tracker.applyEvent(
      { type: 'interaction_cleared', node_id: 'worker', task_id: 't1' },
      T0 + 5_000
    )
    const after = tracker.tick(T0 + 20_000)
    expect(after.count).toBe(0)
    expect(after.newlyAttention).toHaveLength(0)
  })

  it('dedups per attention cycle and restarts a cycle only after clearing', () => {
    const tracker = new DecisionAttentionTracker()
    tracker.hydrate(baseSnapshot(), T0)
    tracker.applyEvent({ type: 'interaction', interaction: makeInteraction('worker') }, T0)
    expect(tracker.tick(T0 + 15_000).newlyAttention).toHaveLength(1)

    const escalated = tracker.applyEvent(
      {
        type: 'interaction',
        interaction: makeInteraction('worker', {
          escalated_to_user: true,
          escalation_note: '需要生产环境发布确认',
        }),
      },
      T0 + 16_000
    )
    expect(escalated?.count).toBe(1)
    expect(escalated?.newlyAttention).toHaveLength(0)

    tracker.applyEvent(
      { type: 'interaction_cleared', node_id: 'worker', task_id: 't1' },
      T0 + 20_000
    )
    expect(tracker.count).toBe(0)
    const nextCycle = tracker.applyEvent(
      {
        type: 'interaction',
        interaction: makeInteraction('worker', { escalated_to_user: true }, 'trust'),
      },
      T0 + 21_000
    )
    expect(nextCycle?.newlyAttention).toHaveLength(1)
  })

  it('restores count on hydration without replaying backlog notifications and prunes deleted tasks', () => {
    const tracker = new DecisionAttentionTracker()
    const snap = baseSnapshot()
    snap.interactions = [makeInteraction('root', { escalated_to_user: true })]
    const hydrated = tracker.hydrate(snap, T0)
    expect(hydrated.count).toBe(1)
    expect(hydrated.newlyAttention).toHaveLength(0)

    const removed = tracker.applyEvent({ type: 'tasks', project_id: 'p1', tasks: [] }, T0 + 100)
    expect(removed?.count).toBe(0)
  })
})

describe('DecisionNotificationsController', () => {
  let now: number
  let unfocused: boolean
  let settings: UiSettings
  let snapshot: StudioSnapshot
  let reports: UserReport[]
  let sent: { title: string; body: string; click: () => void }[]
  let badges: BadgePresentation[]
  let navigations: unknown[]
  let focusedCount: number
  let controller: DecisionNotificationsController

  const flushMicrotasks = async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    now = T0
    unfocused = true
    settings = { ...DEFAULT_UI_SETTINGS }
    snapshot = baseSnapshot()
    reports = []
    sent = []
    badges = []
    navigations = []
    focusedCount = 0
    const fakeView = {
      webContents: {
        isDestroyed: () => false,
        isLoading: () => false,
        send: (channel: string, payload: unknown) => navigations.push({ channel, payload }),
      },
    } as unknown as WebContentsView
    controller = new DecisionNotificationsController({
      platform: 'darwin',
      getSnapshot: async () => snapshot,
      getUiSettings: async () => settings,
      listReports: async () => ({ items: reports }),
      getMainWindow: () => null as BaseWindow | null,
      focusMainWindow: () => {
        focusedCount += 1
        return fakeView
      },
      isUnfocused: () => unfocused,
      showNotification: (title, body, click) => sent.push({ title, body, click }),
      presentBadge: (presentation) => badges.push(presentation),
      now: () => now,
    })
    await controller.start()
  })

  afterEach(() => {
    controller.dispose()
    vi.useRealTimers()
  })

  const advance = async (ms: number) => {
    now += ms
    await vi.advanceTimersByTimeAsync(ms)
    await flushMicrotasks()
  }

  it('coalesces worker grace expiry into one OS notification and navigates on click', async () => {
    controller.handleEvent({ type: 'interaction', interaction: makeInteraction('worker') })
    expect(badges.at(-1)?.badgeText).toBe('')
    await advance(15_000)
    expect(badges.at(-1)?.badgeText).toBe('1')
    expect(sent).toHaveLength(0)
    await advance(3_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.title).toBe('需要你的决策')
    sent[0]?.click()
    expect(focusedCount).toBe(1)
    expect(navigations).toEqual([
      {
        channel: IPC.NOTIFICATION_NAVIGATE,
        payload: { project_id: 'p1', task_id: 't1', node_id: 'worker' },
      },
    ])
  })

  it('suppresses OS notifications while focused and cancels a pending batch on focus', async () => {
    unfocused = false
    controller.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    expect(badges.at(-1)?.badgeText).toBe('1')
    await advance(5_000)
    expect(sent).toHaveLength(0)

    unfocused = true
    controller.handleWindowFocus(false)
    controller.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('worker', { escalated_to_user: true }),
    })
    await advance(1_000)
    controller.handleWindowFocus(true)
    await advance(5_000)
    expect(sent).toHaveLength(0)
    expect(badges.at(-1)?.badgeText).toBe('2')
  })

  it('clears badge immediately when interaction clears or dock_badge is disabled', async () => {
    controller.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    expect(badges.at(-1)?.badgeText).toBe('1')
    controller.handleEvent({ type: 'interaction_cleared', node_id: 'root', task_id: 't1' })
    expect(badges.at(-1)?.badgeText).toBe('')

    controller.handleEvent({
      type: 'interaction',
      interaction: makeInteraction('root', { escalated_to_user: true }),
    })
    controller.updateUiSettings({ ...settings, dock_badge: false })
    expect(badges.at(-1)?.badgeText).toBe('')
    expect(badges.at(-1)?.title).toBe('Agent Studio')
  })

  it('keeps user report notifications off by default and ignores markRead repeats and history', async () => {
    const makeReport = (id: string, createdAt: number): UserReport =>
      ({
        id,
        task_id: 't1',
        node_id: 'root',
        node_name: 'Boss',
        title: `汇报 ${id}`,
        body: '完成',
        created_at: createdAt,
      }) as UserReport

    reports = [makeReport('r1', T0 + 1_000)]
    controller.handleEvent({ type: 'reports', task_id: 't1' })
    await advance(4_000)
    expect(sent).toHaveLength(0)

    controller.updateUiSettings({ ...settings, notify_on_user_report: true })
    reports = [makeReport('r0', T0 - 3600_000)]
    controller.handleEvent({ type: 'reports', task_id: 't1' })
    await advance(4_000)
    expect(sent).toHaveLength(0)

    reports = [makeReport('r0', T0 - 3600_000), makeReport('r2', T0 + 5_000)]
    const event: StudioEvent = { type: 'reports', task_id: 't1' }
    controller.handleEvent(event)
    await flushMicrotasks()
    controller.handleEvent(event)
    await advance(3_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.title).toBe('新的关键汇报')
    expect(sent[0]?.body).toContain('汇报 r2')
  })
})
