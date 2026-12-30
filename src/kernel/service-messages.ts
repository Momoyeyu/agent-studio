import type {
  AgentNode,
  MessageDeliveryResult,
  MessageKind,
  NodeInterruptResult,
  SendMessageInput,
} from '../shared/types.ts'
import { getUserMessage, resetUserMessageForResend } from './db-user-messages.ts'
import type { NodeServiceHost } from './node-service-host.ts'

type MessageHost = Pick<
  NodeServiceHost,
  'assertTaskWritable' | 'requireNode' | 'resolveTargets' | 'db' | 'pty' | 'emit'
>

const formatEnvelope = (fromNode: AgentNode | null, kind: MessageKind, body: string): string => {
  if (!fromNode) return body
  const safeBody = body.replaceAll('</studio-message>', '<\\/studio-message>')
  const replyCmd = fromNode.parent_id
    ? `studio send ${fromNode.id} "..." | Report to leader: studio report "..."`
    : `studio send ${fromNode.id} "..."`
  const hint =
    kind === 'report'
      ? `From ${fromNode.name} (${fromNode.id}). No reply needed unless action is required.`
      : `From ${fromNode.name} (${fromNode.id}). Reply only if action is needed (no ACKs): ${replyCmd} (load /agent-studio skill for team commands)`
  return [
    `<studio-message from="${fromNode.name}" from_id="${fromNode.id}" kind="${kind}">`,
    safeBody,
    `</studio-message>`,
    `[studio] ${hint}`,
  ].join('\n')
}

export const sendMessages = async (
  service: MessageHost,
  input: SendMessageInput,
  options: { autoStart?: boolean }
): Promise<MessageDeliveryResult[]> => {
  service.assertTaskWritable(input.task_id)
  const fromNode = input.from_node_id ? service.requireNode(input.from_node_id) : null
  const targets = input.targets.flatMap((t) =>
    service.resolveTargets(input.task_id, t, input.from_node_id)
  )
  if (targets.length === 0) return []
  const kind: MessageKind = input.kind ?? 'send'
  const payload = formatEnvelope(fromNode, kind, input.body)
  const results: MessageDeliveryResult[] = []

  for (const target of targets) {
    service.assertTaskWritable(input.task_id)
    const msg = service.db.insertMessage({
      task_id: input.task_id,
      from_node_id: fromNode?.id ?? null,
      to_node_id: target.id,
      kind,
      body: input.body,
    })
    const countedUnread = Boolean(fromNode || kind === 'system')
    if (countedUnread) service.db.incrementUnread(target.id, 1)
    const delivered = await service.pty.wakes.deliverMessage({
      target,
      messageId: msg.id,
      payload,
      fromNode,
      kind,
      interrupt: input.interrupt === true,
      autoStart: options.autoStart,
    })
    if (countedUnread && delivered.delivery === 'failed') service.db.incrementUnread(target.id, -1)
    results.push(delivered)
  }
  service.emit.nodes(input.task_id)
  return results
}

/**
 * Explicit user-confirmed resend of a direct user prompt that is known not to have landed.
 * Reuses the original row so the unconfirmed list clears once it is resent; never called automatically.
 */
export const resendUserMessage = async (
  service: Pick<NodeServiceHost, 'assertTaskWritable' | 'db' | 'pty'>,
  messageId: string
): Promise<{ task_id: string; result: MessageDeliveryResult }> => {
  const row = getUserMessage(service.db, messageId)
  if (!row) throw new Error(`User message not found: ${messageId}`)
  service.assertTaskWritable(row.task_id)
  if (row.delivery !== 'failed') throw new Error('Only an undelivered message can be resent')
  const target = service.db.getNode(row.to_node_id)
  if (target?.task_id !== row.task_id) throw new Error('Target agent no longer exists')
  resetUserMessageForResend(service.db, messageId)
  let result: MessageDeliveryResult | undefined
  try {
    result = await service.pty.wakes.deliverMessage({
      target,
      messageId: row.id,
      payload: row.body,
      fromNode: null,
      kind: 'user',
      autoStart: true,
    })
    return { task_id: row.task_id, result }
  } finally {
    if (!result || result.delivery === 'failed') {
      service.db.setMessageDelivery(row.id, 'failed', row.delivery_reason)
    }
  }
}

export const interruptNodes = async (
  service: Pick<NodeServiceHost, 'resolveTargets' | 'pty' | 'send'>,
  taskId: string,
  target: string,
  message?: string,
  callerId?: string | null
): Promise<NodeInterruptResult[]> => {
  const nodes = service.resolveTargets(taskId, target, callerId)
  const body = message?.trim()
  const results: NodeInterruptResult[] = []
  for (const node of nodes) {
    if (!body) {
      results.push({
        node_id: node.id,
        name: node.name,
        interrupt: await service.pty.interrupt(node.id),
      })
      continue
    }
    const [delivery] = await service.send(
      {
        task_id: taskId,
        from_node_id: callerId ?? null,
        targets: [node.id],
        body,
        kind: 'send',
        interrupt: true,
      },
      { autoStart: false }
    )
    results.push({
      node_id: node.id,
      name: node.name,
      interrupt:
        delivery?.interrupt ?? (delivery?.delivery === 'failed' ? 'not_running' : 'queued'),
      ...(delivery?.delivery ? { delivery: delivery.delivery } : {}),
      ...(delivery?.reason ? { reason: delivery.reason } : {}),
    })
  }
  return results
}
