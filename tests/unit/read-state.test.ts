import { afterEach, describe, expect, it } from 'vitest'
import {
  clearReadSurface,
  findVisibleUnreadNode,
  isNodeVisibleAtBottom,
  setReadSurface,
} from '../../src/renderer/src/read-state.ts'

const node = (id: string, unread_count: number) => ({ id, task_id: 't1', unread_count })

describe('read-state', () => {
  afterEach(() => {
    clearReadSurface('n1', 'terminal')
    clearReadSurface('n1', 'chat')
    clearReadSurface('n2', 'terminal')
  })

  it('marks a visible node at bottom as read and ignores background or scrolled-up nodes', () => {
    const nodes = [node('n1', 2), node('n2', 5)]
    expect(findVisibleUnreadNode(nodes)).toBeUndefined()

    setReadSurface('n1', 'terminal', true)
    expect(isNodeVisibleAtBottom('n1')).toBe(true)
    expect(isNodeVisibleAtBottom('n2')).toBe(false)
    expect(findVisibleUnreadNode(nodes)?.id).toBe('n1')
    expect(findVisibleUnreadNode([node('n1', 0), node('n2', 5)])).toBeUndefined()

    setReadSurface('n1', 'terminal', false)
    expect(isNodeVisibleAtBottom('n1')).toBe(false)
    expect(findVisibleUnreadNode(nodes)).toBeUndefined()

    setReadSurface('n1', 'terminal', true)
    expect(findVisibleUnreadNode(nodes)?.id).toBe('n1')
  })

  it('switches between terminal and chat surfaces and clears only the matching view', () => {
    setReadSurface('n1', 'terminal', true)
    setReadSurface('n1', 'chat', true)
    clearReadSurface('n1', 'terminal')
    expect(isNodeVisibleAtBottom('n1')).toBe(true)

    clearReadSurface('n1', 'chat')
    expect(isNodeVisibleAtBottom('n1')).toBe(false)
  })
})
