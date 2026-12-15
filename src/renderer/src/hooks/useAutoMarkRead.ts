import { useCallback, useEffect } from 'react'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { findVisibleUnreadNode, subscribeReadSurface } from '../read-state.ts'

export const useAutoMarkRead = (nodes: readonly AgentNode[]): void => {
  const markVisibleRead = useCallback(() => {
    const target = findVisibleUnreadNode(nodes)
    if (target) void api.markNodeRead(target.task_id, target.id).catch(() => undefined)
  }, [nodes])

  useEffect(() => {
    markVisibleRead()
    return subscribeReadSurface(markVisibleRead)
  }, [markVisibleRead])
}
