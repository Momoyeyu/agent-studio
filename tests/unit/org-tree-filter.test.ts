import { describe, expect, it } from 'vitest'
import {
  areAllParentsCollapsed,
  collectAncestorIds,
  computeOrgTreeFilter,
  getCollapsibleParentIds,
  isAttentionNode,
  matchesOrgTreeQuery,
  parseCollapsedIds,
  pruneTaskSidebarStorage,
  sidebarAttentionStorageKey,
} from '../../src/renderer/src/components/org-tree-filter.ts'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../src/shared/types.ts'

const makeNode = (
  id: string,
  parentId: string | null,
  overrides: Partial<AgentNode> = {}
): AgentNode =>
  ({
    id,
    task_id: 't1',
    parent_id: parentId,
    name: id,
    role: parentId === null ? 'leader' : 'worker',
    preset_id: 'claude',
    startup_command: null,
    status: 'running',
    unread_count: 0,
    sort_order: 0,
    ...overrides,
  }) as AgentNode

const nodes: AgentNode[] = [
  makeNode('boss', null, { name: 'Boss' }),
  makeNode('lead', 'boss', { name: 'Dev-Lead', role: 'leader' }),
  makeNode('ui', 'lead', { name: 'UI-Dev' }),
  makeNode('qa', 'boss', { name: 'QA', preset_id: 'codex', unread_count: 3 }),
]

const presets = [
  { id: 'claude', display_name: 'Claude Code' },
  { id: 'codex', display_name: 'Codex CLI' },
] as CommandPreset[]

describe('org-tree-filter', () => {
  it('matches name, role, and CLI display name case-insensitively', () => {
    expect(matchesOrgTreeQuery(nodes[1]!, presets[0], 'dev-lead')).toBe(true)
    expect(matchesOrgTreeQuery(nodes[1]!, presets[0], 'leader claude')).toBe(true)
    expect(matchesOrgTreeQuery(nodes[3]!, presets[1], 'CODEX')).toBe(true)
    expect(matchesOrgTreeQuery(nodes[3]!, presets[1], 'claude')).toBe(false)
  })

  it('returns null visibility sets when no filter is active', () => {
    const result = computeOrgTreeFilter(nodes, presets, {}, { query: '   ', attentionOnly: false })
    expect(result).toEqual({
      active: false,
      matchCount: 4,
      matchedIds: null,
      visibleIds: null,
      autoExpandIds: null,
    })
  })

  it('keeps matched nodes and auto-expands only their ancestors', () => {
    const result = computeOrgTreeFilter(
      nodes,
      presets,
      {},
      { query: 'UI-Dev', attentionOnly: false }
    )
    expect(result.active).toBe(true)
    expect(result.matchCount).toBe(1)
    expect([...result.matchedIds!]).toEqual(['ui'])
    expect([...(result.visibleIds ?? [])].sort()).toEqual(['boss', 'lead', 'ui'])
    expect([...(result.autoExpandIds ?? [])].sort()).toEqual(['boss', 'lead'])
    expect(result.autoExpandIds?.has('ui')).toBe(false)
  })

  it('filters attention-only nodes by escalation or unread count', () => {
    const interactions: Record<string, NodeInteractionState> = {
      ui: {
        node_id: 'ui',
        kind: 'input',
        label: 'Confirm',
        escalated_to_user: true,
      } as unknown as NodeInteractionState,
    }
    expect(isAttentionNode(nodes[2]!, interactions.ui)).toBe(true)
    expect(isAttentionNode(nodes[3]!)).toBe(true)
    expect(isAttentionNode(nodes[0]!)).toBe(false)

    const result = computeOrgTreeFilter(nodes, presets, interactions, {
      query: '',
      attentionOnly: true,
    })
    expect(result.matchCount).toBe(2)
    expect(result.matchedIds).toBeNull()
    expect(result.visibleIds?.has('qa')).toBe(true)
    expect(result.visibleIds?.has('ui')).toBe(true)
    expect(result.visibleIds?.has('boss')).toBe(true)
    expect(result.visibleIds?.has('lead')).toBe(true)
  })

  it('handles empty match results and cyclic parent references safely', () => {
    const empty = computeOrgTreeFilter(
      nodes,
      presets,
      {},
      { query: 'nonexistent', attentionOnly: false }
    )
    expect(empty.matchCount).toBe(0)
    expect(empty.visibleIds?.size).toBe(0)

    const cyclic = new Map<string, { id: string; parent_id: string | null }>([
      ['a', { id: 'a', parent_id: 'b' }],
      ['b', { id: 'b', parent_id: 'a' }],
    ])
    expect(collectAncestorIds(cyclic, 'a')).toEqual(['b'])
  })

  it('collapsing all parent branches leaves only top-level Boss nodes visible', () => {
    const parentIds = getCollapsibleParentIds(nodes)
    expect(parentIds.sort()).toEqual(['boss', 'lead'])
    expect(areAllParentsCollapsed(parentIds, new Set())).toBe(false)
    const collapsed = new Set(parentIds)
    expect(areAllParentsCollapsed(parentIds, collapsed)).toBe(true)
    const visibleRoots = nodes.filter((n) => !n.parent_id || !collapsed.has(n.parent_id))
    expect(visibleRoots.map((n) => n.id)).toEqual(['boss'])
  })

  it('parses and prunes persisted sidebar storage safely', () => {
    expect(parseCollapsedIds('not json')).toEqual(new Set())
    expect(parseCollapsedIds('{"bad":true}')).toEqual(new Set())
    expect(parseCollapsedIds('["boss","stale",1]', new Set(['boss', 'lead']))).toEqual(
      new Set(['boss'])
    )

    const removed: string[] = []
    pruneTaskSidebarStorage(new Set(['t1']), { removeItem: (key) => removed.push(key) })
    expect(removed).toContain(sidebarAttentionStorageKey('t1'))
    expect(removed).toContain('agent-studio-org-collapsed:t1')
  })
})
