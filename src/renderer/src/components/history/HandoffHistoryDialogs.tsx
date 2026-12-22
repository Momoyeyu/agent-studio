import { useState } from 'react'
import { useToast } from '@/ui'
import type { AgentNode, CommandPreset, NodeHandoffState } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import type { WorkspaceDialogsState } from '../../hooks/useWorkspaceDialogs.ts'
import { HandoffDetailDialog } from '../dialogs/HandoffDetailDialog.tsx'
import { HandoffReturnConfirm, type HandoffReturnRequest } from './HandoffReturnConfirm.tsx'
import { SessionHistoryDialog } from './SessionHistoryDialog.tsx'

/**
 * The handoff details panel, the node history dialog and the one-step return they share. The
 * confirmation lives here so it survives the panel closing when the kernel dismisses the handoff.
 */
export const HandoffHistoryDialogs = ({
  presets,
  allNodes,
  dialogs,
  handoffDetail,
  handoffDetailNodeName,
  onUpsertNode,
}: {
  presets: CommandPreset[]
  allNodes: AgentNode[]
  dialogs: WorkspaceDialogsState
  handoffDetail: NodeHandoffState | undefined
  handoffDetailNodeName: string | undefined
  onUpsertNode: (node: AgentNode) => void
}) => {
  const toast = useToast()
  const { handoffDetailNodeId, setHandoffDetailNodeId, historyNode, setHistoryNode } = dialogs
  const [returnRequest, setReturnRequest] = useState<HandoffReturnRequest | null>(null)
  const [revision, setRevision] = useState(0)
  const liveHistoryNode = historyNode
    ? (allNodes.find(({ id }) => id === historyNode.id) ?? historyNode)
    : null
  const isReturning = (nodeId: string) => returnRequest?.node.id === nodeId
  // One confirmation at a time; later clicks are ignored until it closes.
  const requestReturn = (request: HandoffReturnRequest) =>
    setReturnRequest((current) => current ?? request)

  return (
    <>
      {handoffDetailNodeId && handoffDetail && (
        <HandoffDetailDialog
          nodeName={handoffDetailNodeName ?? handoffDetailNodeId}
          handoff={handoffDetail}
          returnBusy={isReturning(handoffDetail.node_id)}
          refreshKey={revision}
          onClose={() => setHandoffDetailNodeId(null)}
          onRetry={async () => {
            await api.retryHandoff(handoffDetail.task_id, handoffDetail.node_id)
          }}
          onOpenHistory={() => {
            const node = allNodes.find(({ id }) => id === handoffDetail.node_id)
            setHandoffDetailNodeId(null)
            if (node) setHistoryNode(node)
          }}
          onRequestReturn={requestReturn}
        />
      )}
      {liveHistoryNode && (
        <SessionHistoryDialog
          key={liveHistoryNode.id}
          node={liveHistoryNode}
          presets={presets}
          refreshKey={revision}
          returnBusy={isReturning(liveHistoryNode.id)}
          onClose={() => setHistoryNode(null)}
          onRequestReturn={requestReturn}
        />
      )}
      {returnRequest && (
        <HandoffReturnConfirm
          request={returnRequest}
          presets={presets}
          onClose={() => setReturnRequest(null)}
          onSettled={() => setRevision((value) => value + 1)}
          onReturned={(result) => {
            onUpsertNode(result.node)
            setHandoffDetailNodeId((current) => (current === result.node.id ? null : current))
            toast.success(`${returnRequest.node.name} 已返回接力前的会话`)
          }}
        />
      )}
    </>
  )
}
