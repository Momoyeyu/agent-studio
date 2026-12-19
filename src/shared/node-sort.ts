import type { AgentNode } from './types.ts'

export type NodeSortFields = Pick<AgentNode, 'id' | 'name' | 'created_at'>

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

const compareIds = (a: string, b: string): number => {
  if (a === b) return 0
  return a < b ? -1 : 1
}

export const compareAgentNodes = (a: NodeSortFields, b: NodeSortFields): number =>
  nameCollator.compare(a.name, b.name) || a.created_at - b.created_at || compareIds(a.id, b.id)

export const sortAgentNodes = <T extends NodeSortFields>(nodes: readonly T[]): T[] =>
  [...nodes].sort(compareAgentNodes)
