import { useCallback, useState } from 'react'
import { useToast } from '@/ui'
import type { AgentNode } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { reportLaunchError } from '../components/PresetInstallHint.tsx'

export const useNodeLifecycleActions = () => {
  const toast = useToast()
  const [retryingHandoffNodeId, setRetryingHandoffNodeId] = useState<string | null>(null)

  const retryHandoff = useCallback(
    (node: AgentNode) => {
      setRetryingHandoffNodeId(node.id)
      void api
        .retryHandoff(node.task_id, node.id)
        .catch((err) => reportLaunchError(toast, err))
        .finally(() => setRetryingHandoffNodeId((prev) => (prev === node.id ? null : prev)))
    },
    [toast]
  )

  return { retryingHandoffNodeId, retryHandoff }
}
