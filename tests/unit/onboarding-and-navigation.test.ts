import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_STUDIO_REPO_URL,
  ONBOARDING_CARDS,
  STAR_CARD_COPY,
} from '../../src/renderer/src/components/onboarding/onboarding-copy.ts'
import {
  isDeliveredHandoffMilestone,
  NewUserReportDetector,
  shouldShowStarCard,
} from '../../src/renderer/src/components/onboarding/star-card-state.ts'
import {
  invalidateTaskEntry,
  orgCollapsedStorageKey,
  parseCollapsedIds,
  SIDEBAR_CLEAR_FILTER_EVENT,
  sidebarAttentionStorageKey,
} from '../../src/renderer/src/components/org-tree-filter.ts'
import {
  expandStoredAncestors,
  REVEAL_NODE_EVENT,
  type RevealNodeDetail,
  revealNodeInSidebar,
} from '../../src/renderer/src/notification-navigation.ts'
import {
  createStoreCollections,
  dispatchStudioEvent,
  type StoreEventHandlers,
} from '../../src/renderer/src/store-events.ts'
import type { NodeHandoffState, StudioEvent } from '../../src/shared/types.ts'

const createMemoryStorage = () => {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value))
    },
    removeItem: (key: string) => {
      map.delete(key)
    },
    clear: () => map.clear(),
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Star card once-in-a-lifetime gating', () => {
  it('shows only while pending and only when a real milestone arrives', () => {
    expect(shouldShowStarCard('pending', false)).toBe(false)
    expect(shouldShowStarCard('pending', true)).toBe(true)
    expect(shouldShowStarCard('done', true)).toBe(false)
    expect(shouldShowStarCard(undefined, true)).toBe(false)
    expect(isDeliveredHandoffMilestone({ status: 'delivered' })).toBe(true)
    expect(
      isDeliveredHandoffMilestone({ status: 'waiting_user' } as Pick<NodeHandoffState, 'status'>)
    ).toBe(false)
  })

  it('ignores startup backlog, markRead and delete refreshes, firing only on newly arriving reports', () => {
    const detector = new NewUserReportDetector()
    expect(detector.observe('t1', [{ id: 'old-1' }, { id: 'old-2' }])).toBe(false)
    expect(detector.observe('t1', [{ id: 'old-1' }, { id: 'old-2' }])).toBe(false)
    expect(detector.observe('t1', [{ id: 'old-1' }])).toBe(false)
    expect(detector.observe('t1', [{ id: 'old-1' }, { id: 'new-1' }])).toBe(true)
    expect(detector.observe('t1', [{ id: 'old-1' }, { id: 'new-1' }])).toBe(false)

    detector.prune(new Set(['t2']))
    expect(detector.observe('t1', [{ id: 'old-1' }, { id: 'new-1' }])).toBe(false)
  })
})

describe('sidebar reveal for notification navigation', () => {
  it('expands only target ancestors while preserving unrelated collapsed nodes', () => {
    const next = expandStoredAncestors(JSON.stringify(['root', 'lead', 'other-team']), [
      'lead',
      'root',
    ])
    expect(JSON.parse(next)).toEqual(['other-team'])
    expect(expandStoredAncestors('not-json', ['root'])).toBe('[]')
  })

  it('clears task attention filter, expands ancestors, and broadcasts a reveal event', () => {
    const storage = createMemoryStorage()
    const events: CustomEvent<RevealNodeDetail>[] = []
    const fakeWindow = {
      localStorage: storage,
      dispatchEvent: (event: Event) => {
        events.push(event as CustomEvent<RevealNodeDetail>)
        return true
      },
    }
    vi.stubGlobal('window', fakeWindow)
    storage.setItem(sidebarAttentionStorageKey('t1'), '1')
    storage.setItem(
      orgCollapsedStorageKey('t1'),
      JSON.stringify(['root', 'lead', 'sibling-parent'])
    )

    revealNodeInSidebar('t1', 'worker', [
      { id: 'root', parent_id: null },
      { id: 'lead', parent_id: 'root' },
      { id: 'sibling-parent', parent_id: 'root' },
      { id: 'worker', parent_id: 'lead' },
    ])

    expect(storage.getItem(sidebarAttentionStorageKey('t1'))).toBeNull()
    expect(JSON.parse(storage.getItem(orgCollapsedStorageKey('t1')) ?? '[]')).toEqual([
      'sibling-parent',
    ])
    expect(events).toHaveLength(2)
    expect(events[0]?.type).toBe(SIDEBAR_CLEAR_FILTER_EVENT)
    expect(events[0]?.detail).toEqual({ taskId: 't1' })
    expect(events[1]?.type).toBe(REVEAL_NODE_EVENT)
    expect(events[1]?.detail).toEqual({
      taskId: 't1',
      nodeId: 'worker',
      ancestorIds: ['lead', 'root'],
    })
  })

  it('invalidates cached target-task filter and collapse entries on cross-task reveal', () => {
    const storage = createMemoryStorage()
    const listeners = new Map<string, (event: Event) => void>()
    vi.stubGlobal('window', {
      localStorage: storage,
      addEventListener: (type: string, fn: (event: Event) => void) => listeners.set(type, fn),
      dispatchEvent: (event: Event) => {
        listeners.get(event.type)?.(event)
        return true
      },
    })

    // User leaves AlphaTask with a stale search, attention-only mode, and collapsed root, then
    // views BetaTask when a notification for AlphaTask's child arrives.
    const currentTaskId = 'beta'
    let queryEntry = { taskId: 'alpha' as string | undefined, query: 'alpha-no-match' }
    let attentionEntry = { taskId: 'alpha' as string | undefined, value: true }
    let collapseEntry = {
      taskId: 'alpha' as string | undefined,
      collapsed: new Set(['r1']),
    }
    storage.setItem(sidebarAttentionStorageKey('alpha'), '1')
    storage.setItem(orgCollapsedStorageKey('alpha'), JSON.stringify(['r1']))

    listeners.set(SIDEBAR_CLEAR_FILTER_EVENT, (event) => {
      const target = (event as CustomEvent<{ taskId?: string }>).detail?.taskId
      queryEntry = invalidateTaskEntry(queryEntry, currentTaskId, target, () => ({
        taskId: currentTaskId,
        query: '',
      }))
      attentionEntry = invalidateTaskEntry(attentionEntry, currentTaskId, target, () => ({
        taskId: currentTaskId,
        value: storage.getItem(sidebarAttentionStorageKey(currentTaskId)) === '1',
      }))
    })
    listeners.set(REVEAL_NODE_EVENT, (event) => {
      const detail = (event as CustomEvent<RevealNodeDetail>).detail
      collapseEntry = invalidateTaskEntry(collapseEntry, currentTaskId, detail.taskId, () => ({
        taskId: currentTaskId,
        collapsed: parseCollapsedIds(storage.getItem(orgCollapsedStorageKey(currentTaskId))),
      }))
    })

    revealNodeInSidebar('alpha', 'c1', [
      { id: 'r1', parent_id: null },
      { id: 'c1', parent_id: 'r1' },
    ])

    // React switches to AlphaTask: cached entries no longer match, so hooks read localStorage
    // instead of reviving the stale search/attention/collapse values.
    const switchedTaskId = 'alpha'
    const query = queryEntry.taskId === switchedTaskId ? queryEntry.query : ''
    const attentionOnly =
      attentionEntry.taskId === switchedTaskId
        ? attentionEntry.value
        : storage.getItem(sidebarAttentionStorageKey(switchedTaskId)) === '1'
    const collapsed =
      collapseEntry.taskId === switchedTaskId
        ? collapseEntry.collapsed
        : parseCollapsedIds(storage.getItem(orgCollapsedStorageKey(switchedTaskId)))

    expect(query).toBe('')
    expect(attentionOnly).toBe(false)
    expect([...collapsed]).toEqual([])
  })
})

describe('input status store event dispatch', () => {
  it('forwards draft and rejection notices without touching collection revisions', () => {
    const collections = createStoreCollections()
    const notifyDraftRestored = vi.fn()
    const notifyInputRejected = vi.fn()
    const handlers = {
      setProjects: vi.fn(),
      setTasks: vi.fn(),
      setNodes: vi.fn(),
      setPresets: vi.fn(),
      setHandoffs: vi.fn(),
      setInteractions: vi.fn(),
      setRecoveryStatus: vi.fn(),
      bumpRecoveryRevision: vi.fn(),
      notifyHandoff: vi.fn(),
      notifyInteractionEscalated: vi.fn(),
      notifyTerminal: vi.fn(),
      notifyDraftRestored,
      notifyInputRejected,
      refreshReports: vi.fn(),
      pruneReportsForTasks: vi.fn(),
      syncPrunedMemory: vi.fn(),
    } satisfies StoreEventHandlers

    const event: StudioEvent = {
      type: 'draft_restored',
      node_id: 'worker',
      task_id: 't1',
      chars: 42,
    }
    dispatchStudioEvent(collections, event, handlers)
    expect(notifyDraftRestored).toHaveBeenCalledWith(event)
    dispatchStudioEvent(
      collections,
      { type: 'input_rejected', node_id: 'worker', message: '未发送本次输入' },
      handlers
    )
    expect(notifyInputRejected).toHaveBeenCalledExactlyOnceWith('worker', '未发送本次输入')
    expect(collections.revisions).toEqual({
      projects: 0,
      tasks: 0,
      nodes: 0,
      presets: 0,
      handoffs: 0,
      interactions: 0,
    })
  })
})

describe('onboarding copy and clean-room guardrails', () => {
  it('ships three bilingual cards and the canonical GitHub repository URL', () => {
    expect(ONBOARDING_CARDS).toHaveLength(3)
    expect(ONBOARDING_CARDS[0]?.title).toBe('不是多开几个终端，是带一支团队。')
    expect(ONBOARDING_CARDS[1]?.subtitle).toBe('Your CLIs, running as themselves.')
    expect(ONBOARDING_CARDS[2]?.title).toBe('你只管提需求、拍板。')
    expect(STAR_CARD_COPY.title).toBe('顺手的话，去 GitHub 点个 Star？')
    expect(AGENT_STUDIO_REPO_URL).toBe('https://github.com/Momoyeyu/agent-studio')
  })

  it('keeps vendor-neutral copy free of internal wrapper or service names', () => {
    const root = resolve(import.meta.dirname, '../..')
    const files = [
      'src/shared/decision-attention.ts',
      'src/shared/notification-batch.ts',
      'src/shared/notifications/decision-notifications-core.ts',
      'src/renderer/src/components/onboarding/onboarding-copy.ts',
    ]
    for (const file of files) {
      const content = readFileSync(join(root, file), 'utf8')
      expect(content).not.toMatch(/acme-|kimi/i)
    }
  })
})
