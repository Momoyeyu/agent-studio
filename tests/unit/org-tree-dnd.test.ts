import { describe, expect, it } from 'vitest'
import {
  buildOrgTreeIndex,
  canDropOnNode,
  canPromoteToRoot,
} from '../../src/renderer/src/components/org-tree-dnd.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const makeNode = (
  id: string,
  parentId: string | null,
  name = id,
  createdAt = 1,
  role: AgentNode['role'] = 'worker'
): AgentNode => ({
  id,
  task_id: 't-1',
  parent_id: parentId,
  name,
  role,
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default',
  startup_command: null,
  cwd: '/tmp/project',
  status: 'idle',
  session_id: null,
  sort_order: 0,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: createdAt,
  updated_at: 0,
})

const forest = [
  makeNode('root-a', null, 'alpha', 1, 'leader'),
  makeNode('a-child', 'root-a', 'a-child', 2, 'leader'),
  makeNode('a-grandchild', 'a-child', 'a-grandchild', 3),
  makeNode('root-b', null, 'beta', 4, 'leader'),
  makeNode('b-child', 'root-b', 'b-child', 5),
]

describe('multi-root forest org tree index & drag-and-drop', () => {
  it('sorts top-level roots and every sibling group alphabetically in natural order', () => {
    const nodes = [
      makeNode('r10', null, 'team-10', 1),
      makeNode('r2', null, 'Team-2', 2, 'leader'),
      makeNode('c10', 'r2', 'worker-10', 3),
      makeNode('c2', 'r2', 'Worker-2', 4),
      makeNode('r1', null, 'alpha', 5),
    ]
    const index = buildOrgTreeIndex(nodes, 'r10', null)
    expect(index.roots.map((n) => n.name)).toEqual(['alpha', 'Team-2', 'team-10'])
    expect(index.childrenByParent.get('r2')?.map((n) => n.name)).toEqual(['Worker-2', 'worker-10'])
  })

  it('repositions renamed nodes while reusing unchanged sibling list references', () => {
    const nodes = [
      makeNode('a', null, 'alpha'),
      makeNode('b', null, 'beta'),
      makeNode('c', null, 'gamma'),
      makeNode('child', 'c', 'worker-1'),
    ]
    const first = buildOrgTreeIndex(nodes, 'a', null)
    const statusFlip = nodes.map((n) => (n.id === 'b' ? { ...n, status: 'running' as const } : n))
    const second = buildOrgTreeIndex(statusFlip, 'a', first)
    expect(second.childrenByParent.get('c')).toBe(first.childrenByParent.get('c'))

    const renamed = statusFlip.map((n) => (n.id === 'c' ? { ...n, name: 'aardvark' } : n))
    const third = buildOrgTreeIndex(renamed, 'a', second)
    expect(third.roots.map((n) => n.name)).toEqual(['aardvark', 'alpha', 'beta'])
  })

  it('allows cross-tree inside drops and rejects self, current parent, and descendant cycles', () => {
    const index = buildOrgTreeIndex(forest, 'root-a', null)
    expect(canDropOnNode(index, 'root-a', 'b-child')).toBe(true)
    expect(canDropOnNode(index, 'a-grandchild', 'root-b')).toBe(true)
    expect(canDropOnNode(index, 'root-a', 'a-grandchild')).toBe(false)
    expect(canDropOnNode(index, 'a-child', 'root-a')).toBe(false)
    expect(canDropOnNode(index, 'root-a', 'root-a')).toBe(false)
    expect(canDropOnNode(index, null, 'root-a')).toBe(false)
    expect(canDropOnNode(index, 'root-a', 'missing')).toBe(false)
  })

  it('promotes only non-root nodes to the top-level forest', () => {
    const index = buildOrgTreeIndex(forest, 'root-a', null)
    expect(canPromoteToRoot(index, 'a-child')).toBe(true)
    expect(canPromoteToRoot(index, 'b-child')).toBe(true)
    expect(canPromoteToRoot(index, 'root-a')).toBe(false)
    expect(canPromoteToRoot(index, 'root-b')).toBe(false)
    expect(canPromoteToRoot(index, null)).toBe(false)
  })
})
