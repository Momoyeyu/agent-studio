import type { NodeInteractionState, NodeKeyInput, NodeKeyResult } from '../shared/types.ts'
import { detectInteractivePrompt } from './input-writer.ts'
import { agentInteraction, type NodeInteractions } from './node-interactions.ts'
import type { NodeServiceHost } from './node-service-host.ts'

type InteractionHost = Pick<
  NodeServiceHost,
  'requireTask' | 'resolveNode' | 'assertInteractionTargetAccess' | 'db' | 'pty' | 'emit'
>

export const sendInteractionKeys = async (
  service: InteractionHost,
  interactions: NodeInteractions,
  taskId: string,
  target: string,
  input: Omit<NodeKeyInput, 'task_id' | 'target'>,
  callerId?: string | null
): Promise<NodeKeyResult> => {
  service.requireTask(taskId)
  const node = service.resolveNode(taskId, target, callerId)
  service.assertInteractionTargetAccess(callerId, node, 'send keys to')
  const result = await service.pty.sendKeys(node.id, {
    keys: input.keys,
    text: input.text,
    submit: input.submit,
    delayMs: input.delay_ms,
  })
  if (input.note?.trim()) {
    const caller = callerId ? service.db.getNode(callerId) : null
    const parts: string[] = []
    if (input.keys?.length) parts.push(`keys=[${input.keys.join(', ')}]`)
    if (input.text) parts.push(`text=${JSON.stringify(input.text.slice(0, 120))}`)
    service.db.insertMessage({
      task_id: taskId,
      from_node_id: callerId ?? null,
      to_node_id: node.id,
      kind: 'system',
      body: `[interaction:handled] ${caller ? `@${caller.name}` : 'desktop'} -> @${node.name} (${parts.join(' ')}) — ${input.note.trim()}`,
    })
    service.emit.nodes(taskId)
  }
  return {
    node_id: node.id,
    sent_steps: result.sent_steps,
    screen_after: result.screen_after,
    interaction_after: interactions.get(node.id, callerId),
  }
}

export const escalateToUser = (
  service: InteractionHost,
  interactions: NodeInteractions,
  taskId: string,
  target: string,
  reason: string,
  callerId?: string | null
): NodeInteractionState => {
  service.requireTask(taskId)
  const node = service.resolveNode(taskId, target, callerId)
  service.assertInteractionTargetAccess(callerId, node, 'escalate')
  const note = reason.trim() || null
  const next = interactions.escalate(node, note, () =>
    service.pty.isLive(node.id)
      ? detectInteractivePrompt(service.pty.getRenderedScreen(node.id, 28), { preRendered: true })
      : null
  )
  const caller = callerId ? service.db.getNode(callerId) : null
  service.db.insertMessage({
    task_id: node.task_id,
    from_node_id: callerId ?? null,
    to_node_id: node.id,
    kind: 'system',
    body: `[interaction:escalated] ${caller ? `@${caller.name}` : 'desktop'} escalated @${node.name} (${next.kind}) to the user${note ? ` — ${note}` : ''}`,
  })
  service.emit.nodes(node.task_id)
  return callerId ? agentInteraction(next) : next
}
