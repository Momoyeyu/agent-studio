import { describe, expect, it } from 'vitest'
import {
  buildOrgTreeIndex,
  canDropNode,
  resolveDropPosition,
  resolveRootZonePosition,
} from '../../src/renderer/src/components/org-tree-dnd.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const makeNode = (
  id: string,
  parentId: string | null,
  sortOrder: number,
  role: AgentNode['role'] = 'worker'
): AgentNode => ({
  id,
  task_id: 't-1',
  parent_id: parentId,
  name: id,
  role,
  emoji: null,
  preset_id: 'claude',
  model: null,
  mode: 'default',
  startup_command: null,
  cwd: '/tmp/project',
  status: 'idle',
  session_id: null,
  sort_order: sortOrder,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: sortOrder,
  updated_at: 0,
})

const forest = [
  makeNode('root-a', null, 0, 'leader'),
  makeNode('a-child', 'root-a', 0, 'leader'),
  makeNode('a-grandchild', 'a-child', 0),
  makeNode('root-b', null, 1, 'leader'),
  makeNode('b-child', 'root-b', 0),
]

describe('multi-root forest org tree index & drag-and-drop', () => {
  it('lists every top-level node sorted by sort_order', () => {
    const index = buildOrgTreeIndex([...forest].reverse(), 'root-a', null)
    expect(index.roots.map((n) => n.id)).toEqual(['root-a', 'root-b'])
    expect(index.childrenByParent.get('root-a')?.map((n) => n.id)).toEqual(['a-child'])
  })

  it('allows cross-tree inside drops and rejects cycles into descendants', () => {
    const index = buildOrgTreeIndex(forest, 'root-a', null)
    expect(canDropNode(index, 'root-a', 'b-child', 'inside')).toBe(true)
    expect(canDropNode(index, 'a-grandchild', 'root-b', 'inside')).toBe(true)
    expect(canDropNode(index, 'root-a', 'a-grandchild', 'inside')).toBe(false)
    expect(canDropNode(index, 'root-a', 'a-grandchild', 'before')).toBe(false)
    expect(canDropNode(index, 'a-child', 'root-a', 'inside')).toBe(false)
    expect(canDropNode(index, 'root-a', 'root-a', 'inside')).toBe(false)
  })

  it('supports root sibling reorder and promoting children via top/bottom root zones', () => {
    const index = buildOrgTreeIndex(forest, 'root-a', null)
    expect(canDropNode(index, 'root-b', 'root-a', 'before')).toBe(true)
    expect(canDropNode(index, 'root-a', 'root-b', 'after')).toBe(true)
    expect(canDropNode(index, 'root-a', 'root-b', 'before')).toBe(false)
    expect(canDropNode(index, 'root-b', 'root-a', 'after')).toBe(false)

    expect(resolveRootZonePosition(index, 'a-child', 'before')).toBe('before')
    expect(resolveRootZonePosition(index, 'b-child', 'after')).toBe('after')
    expect(resolveRootZonePosition(index, 'root-b', 'before')).toBe('before')
    expect(resolveRootZonePosition(index, 'root-a', 'before')).toBeNull()
    expect(resolveRootZonePosition(index, 'root-b', 'after')).toBeNull()
    expect(canDropNode(index, 'a-child', null, 'inside')).toBe(false)
  })

  it('resolves top/bottom edge drops on root rows as sibling inserts instead of forcing inside', () => {
    const index = buildOrgTreeIndex(forest, 'root-a', null)
    const rootB = index.nodesById.get('root-b')
    if (!rootB) throw new Error('missing root-b')
    const rect = { top: 100, height: 32 }
    expect(resolveDropPosition(index, 'a-child', rootB, 102, rect)).toBe('before')
    expect(resolveDropPosition(index, 'a-child', rootB, 130, rect)).toBe('after')
    expect(resolveDropPosition(index, 'a-child', rootB, 116, rect)).toBe('inside')
  })
})
