import { useEffect, useRef } from 'react'
import { useToast } from '@/ui'
import type { AgentNode, RecoveryStatus } from '../../../shared/types.ts'
import { api } from '../api.ts'
import { createAutoStartTracker, describeAutoStartFailure } from '../auto-start-node.ts'
import { reportLaunchError } from '../components/PresetInstallHint.tsx'

export interface UseAutoStartSelectedNodeInput {
  ready: boolean
  selectedNodeId: string | null
  node: AgentNode | null
  recoveryStatus: RecoveryStatus | null
  upsertNode: (node: AgentNode) => void
}

/**
 * Mounted in App (not WorkspaceStage) so opening Settings never resets the per-visit attempt budget,
 * and every entry path (sidebar, search, notifications, task/project switch, cold start) is covered
 * identically in both Chat and Terminal views.
 */
export const useAutoStartSelectedNode = ({
  ready,
  selectedNodeId,
  node,
  recoveryStatus,
  upsertNode,
}: UseAutoStartSelectedNodeInput): void => {
  const toast = useToast()
  const trackerRef = useRef(createAutoStartTracker())

  useEffect(() => {
    const decision = trackerRef.current.evaluate({ ready, selectedNodeId, node, recoveryStatus })
    if (!decision.start || !node) return
    void api
      .startNode(node.task_id, node.id)
      .then((updated) => {
        upsertNode(updated)
        const failure = describeAutoStartFailure(updated)
        if (failure) toast.error(failure)
      })
      .catch((err) => reportLaunchError(toast, err))
  }, [ready, selectedNodeId, node, recoveryStatus, upsertNode, toast])
}
