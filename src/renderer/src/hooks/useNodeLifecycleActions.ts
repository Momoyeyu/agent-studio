import { useCallback, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'

export const useNodeLifecycleActions = () => {
  const toast = useToast()
  const [retryingHandoffNodeId, setRetryingHandoffNodeId] = useState<string | null>(null)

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

  return { retryingHandoffNodeId, retryHandoff }
}
