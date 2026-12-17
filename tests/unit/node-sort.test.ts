import { afterEach, describe, expect, it, vi } from 'vitest'
import { printTree } from '../../src/cli/format.ts'
import { type NodeSortFields, sortAgentNodes } from '../../src/shared/node-sort.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const item = (id: string, name: string, createdAt = 1): NodeSortFields => ({
  id,
  name,
  created_at: createdAt,
})

const makeNode = (
  id: string,
  name: string,
  parentId: string | null,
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
  sort_order: 99,
  unread_count: 0,
  last_active_at: null,
  exit_code: null,
  created_at: 1,
  updated_at: 1,
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('sortAgentNodes', () => {
  it('sorts case-insensitively with natural numeric order', () => {
    const sorted = sortAgentNodes([
      item('n10', 'worker-10'),
      item('n2', 'Worker-2'),
      item('root', 'worker'),
      item('beta', 'beta'),
      item('alpha', 'Alpha'),
    ])
    expect(sorted.map((n) => n.name)).toEqual(['Alpha', 'beta', 'worker', 'Worker-2', 'worker-10'])
  })

  it('breaks name ties by created_at then id for deterministic ordering', () => {
    const sorted = sortAgentNodes([
      item('b-id', 'Worker', 100),
      item('a-id', 'worker', 100),
      item('z-id', 'worker', 50),
    ])
    expect(sorted.map((n) => n.id)).toEqual(['z-id', 'a-id', 'b-id'])
  })

  it('orders mixed Chinese and English names deterministically regardless of input order', () => {
    const nodes = [
      item('w10', 'worker-10'),
      item('dev', '研发-2'),
      item('dev10', '研发-10'),
      item('w2', 'worker-2'),
      item('boss', 'Boss'),
    ]
    const forward = sortAgentNodes(nodes).map((n) => n.id)
    const reversed = sortAgentNodes([...nodes].reverse()).map((n) => n.id)
    expect(forward).toEqual(reversed)
    expect(forward.indexOf('boss')).toBeLessThan(forward.indexOf('w2'))
    expect(forward.indexOf('w2')).toBeLessThan(forward.indexOf('w10'))
    expect(forward.indexOf('dev')).toBeLessThan(forward.indexOf('dev10'))
  })

  it('does not mutate the input array', () => {
    const nodes = [item('b', 'b'), item('a', 'a')]
    sortAgentNodes(nodes)
    expect(nodes.map((n) => n.name)).toEqual(['b', 'a'])
  })
})

describe('printTree', () => {
  it('prints multi-root forests and every sibling group in alphabetical natural order', () => {
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line)
    })
    const nodes = [
      makeNode('r10', 'team-10', null),
      makeNode('c10', 'worker-10', 'r2'),
      makeNode('r2', 'team-2', null, 'leader'),
      makeNode('c2', 'worker-2', 'r2'),
    ]
    printTree('demo', nodes)
    expect(lines).toEqual([
      'demo',
      '├─ ◆ team-2 [r2] ○ idle',
      '│  ├─ ○ worker-2 [c2] ○ idle',
      '│  └─ ○ worker-10 [c10] ○ idle',
      '└─ ○ team-10 [r10] ○ idle',
    ])
  })
})
