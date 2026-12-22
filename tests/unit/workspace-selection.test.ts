import { describe, expect, it, vi } from 'vitest'
import { createEmptySelectionMemory } from '../../src/renderer/src/selection-memory.ts'
import { useSelectionSync } from '../../src/renderer/src/store-selection.ts'
import type { AgentNode, Project, Task } from '../../src/shared/types.ts'

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useLayoutEffect: (effect: () => void) => effect(),
}))

const projects = [{ id: 'p1' }, { id: 'p2' }] as Project[]
const task = { id: 'a', project_id: 'p1', root_node_id: 'root' } as Task
const other = { id: 'b', project_id: 'p1', root_node_id: 'peer' } as Task
const root = { id: 'root', task_id: 'a', parent_id: null } as AgentNode
const child = { id: 'child', task_id: 'a', parent_id: 'root' } as AgentNode
const peer = { id: 'peer', task_id: 'b', parent_id: null } as AgentNode

const reconcile = (tasks: Task[], nodes: AgentNode[]) => {
  const selection = {
    projectId: 'p1',
    taskId: 'a',
    nodeId: 'child',
    setProjectId: vi.fn(),
    setTaskId: vi.fn(),
    setNodeId: vi.fn(),
  }
  const memory = {
    getMemory: createEmptySelectionMemory,
    commitMemory: vi.fn(),
    syncPrunedMemory: vi.fn(),
  }
  useSelectionSync(true, projects, tasks, nodes, selection, memory)
  return { ...selection, ...memory }
}

describe('workspace selection reconciliation', () => {
  it('does not enqueue the current selection over a recruit response for another task', () => {
    // The nodes update can arrive just before the RPC which navigates to the new peer.
    const result = reconcile([task, other], [root, child, peer])
    expect(result.setProjectId).not.toHaveBeenCalled()
    expect(result.setTaskId).not.toHaveBeenCalled()
    expect(result.setNodeId).not.toHaveBeenCalled()
    expect(result.commitMemory).not.toHaveBeenCalled()
  })

  it.each([
    'p2',
    null,
  ])('follows a moved task to %s without switching away from its child', (projectId) => {
    const result = reconcile([{ ...task, project_id: projectId }, other], [root, child, peer])
    expect(result.setProjectId).toHaveBeenCalledWith(projectId)
    expect(result.setTaskId).toHaveBeenCalledWith('a')
    expect(result.setNodeId).toHaveBeenCalledWith('child')
    expect(result.commitMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        lastNodeByTask: { a: 'child' },
        ...(projectId === null ? { lastIndependentTask: 'a' } : { lastTaskByProject: { p2: 'a' } }),
      })
    )
  })

  it('recovers when the selected node or task no longer exists', () => {
    const removedNode = reconcile([task, other], [root, peer])
    expect(removedNode.setNodeId).toHaveBeenCalledWith('root')
    const removedTask = reconcile([other], [peer])
    expect(removedTask.setTaskId).toHaveBeenCalledWith('b')
    expect(removedTask.setNodeId).toHaveBeenCalledWith('peer')
  })
})
