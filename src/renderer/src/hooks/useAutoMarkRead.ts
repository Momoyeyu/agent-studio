import { useLayoutEffect } from 'react'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  isNodeVisibleAtBottom,
  isReadWindowActive,
  type ReadSurfaceView,
  subscribeReadSurface,
} from '../read-state.ts'

export const useAutoMarkRead = (
  node: AgentNode | null,
  visibleView: ReadSurfaceView | null
): void => {
  const nodeId = node?.id
  const taskId = node?.task_id
  const unreadCount = node?.unread_count
  useLayoutEffect(() => {
    if (!nodeId || !taskId || !visibleView || !unreadCount) return
    const markVisibleRead = () => {
      if (isReadWindowActive() && isNodeVisibleAtBottom(nodeId, visibleView)) {
        void api.markNodeRead(taskId, nodeId).catch(() => undefined)
      }
    }
    markVisibleRead()
    const unsubscribe = subscribeReadSurface(markVisibleRead)
    window.addEventListener('focus', markVisibleRead)
    document.addEventListener('visibilitychange', markVisibleRead)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', markVisibleRead)
      document.removeEventListener('visibilitychange', markVisibleRead)
    }
  }, [nodeId, taskId, unreadCount, visibleView])
}
