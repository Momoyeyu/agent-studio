import { useCallback, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { isNodeLiveStatus } from '../store-events.ts'

export const useNodeLifecycleActions = (upsertNode: (node: AgentNode) => void) => {
  const toast = useToast()
  const [startingNodeId, setStartingNodeId] = useState<string | null>(null)
  const [retryingHandoffNodeId, setRetryingHandoffNodeId] = useState<string | null>(null)
  const startingNodeIdRef = useRef<string | null>(null)

  const startNode = useCallback(
    async (node: AgentNode) => {
      if (startingNodeIdRef.current === node.id) return
      startingNodeIdRef.current = node.id
      setStartingNodeId(node.id)
      try {
        const updated = await api.startNode(node.task_id, node.id)
        upsertNode(updated)
        if (!isNodeLiveStatus(updated)) {
          const exitCode = updated.exit_code !== null ? ` (code ${updated.exit_code})` : ''
          toast.error(`启动失败：${updated.name} 当前状态为 ${updated.status}${exitCode}`)
        }
      } catch (err) {
        toast.error(formatErrorMessage(err))
      } finally {
        if (startingNodeIdRef.current === node.id) startingNodeIdRef.current = null
        setStartingNodeId((prev) => (prev === node.id ? null : prev))
      }
    },
    [upsertNode, toast]
  )

  const retryHandoff = useCallback(
    (node: AgentNode) => {
      setRetryingHandoffNodeId(node.id)
      void api
        .retryHandoff(node.task_id, node.id)
        .catch((err) => toast.error(formatErrorMessage(err)))
        .finally(() => setRetryingHandoffNodeId((prev) => (prev === node.id ? null : prev)))
    },
    [toast]
  )

  return { startingNodeId, retryingHandoffNodeId, startNode, retryHandoff }
}
