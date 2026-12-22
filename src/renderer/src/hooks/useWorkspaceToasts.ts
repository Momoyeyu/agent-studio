import { useEffect, useRef } from 'react'
import type { ToastApi } from '@/ui'
import type { AgentNode, NodeHandoffState, NodeInteractionState } from '../../../shared/types.ts'
import { bindCliInstallToast } from '../store-cli-install.ts'

export interface UseWorkspaceToastsOptions {
  toast: ToastApi
  nodes: AgentNode[]
  onHandoffEvent: (listener: (handoff: NodeHandoffState) => void) => () => void
  onInteractionEscalated: (listener: (interaction: NodeInteractionState) => void) => () => void
  onInputRejected: (listener: (nodeId: string, message: string) => void) => () => void
}

export const useWorkspaceToasts = ({
  toast,
  nodes,
  onHandoffEvent,
  onInteractionEscalated,
  onInputRejected,
}: UseWorkspaceToastsOptions) => {
  const notifiedHandoffsRef = useRef(new Set<string>())
  const nodesRef = useRef(nodes)
  nodesRef.current = nodes
  useEffect(() => bindCliInstallToast(toast), [toast])

  useEffect(() => {
    return onInputRejected((nodeId, message) => {
      const name = nodesRef.current.find((node) => node.id === nodeId)?.name ?? nodeId
      toast.error(`${name} · ${message}`)
    })
  }, [onInputRejected, toast])

  useEffect(() => {
    return onHandoffEvent((handoff: NodeHandoffState) => {
      const key = `${handoff.id}:${handoff.status}`
      if (notifiedHandoffsRef.current.has(key)) return
      if (
        handoff.status !== 'delivered' &&
        handoff.status !== 'failed' &&
        handoff.status !== 'waiting_user'
      ) {
        return
      }
      notifiedHandoffsRef.current.add(key)
      const nodeName =
        nodesRef.current.find((n) => n.id === handoff.node_id)?.name ?? handoff.node_id
      if (handoff.status === 'delivered') {
        toast.success(`接力提示已送达 ${nodeName}（${handoff.to_label}）`)
      } else if (handoff.status === 'waiting_user') {
        toast.info(
          `${nodeName} 正在等待终端确认${handoff.reason ? `（${handoff.reason}）` : ''}，确认后将自动发送接力`
        )
      } else {
        toast.error(`${nodeName} 接力发送失败：${handoff.reason ?? '请重试'}`)
      }
    })
  }, [onHandoffEvent, toast])

  useEffect(() => {
    return onInteractionEscalated((interaction: NodeInteractionState) => {
      const nodeName =
        nodesRef.current.find((n) => n.id === interaction.node_id)?.name ?? interaction.node_id
      const note = interaction.escalation_note?.replace(/\s+/g, ' ').trim()
      toast.info(`${nodeName} 需要你决策 · ${interaction.label}${note ? `：${note}` : ''}`, {
        duration: 6000,
      })
    })
  }, [onInteractionEscalated, toast])
}
