import type { MessageDelivery, StudioEvent } from '../../shared/types.ts'

/** Mirrors the Kernel's widened delivery union until `@shared/types` lands it at integration. */
export type RendererMessageDelivery = MessageDelivery | 'unconfirmed'

/** Row returned by `message.unconfirmed`; fields stay snake_case to match the Kernel DTO. */
export interface UnconfirmedUserMessage {
  message_id: string
  task_id: string
  node_id: string
  body: string
  reason: string | null
  created_at: number
}

/** Mirrors the Kernel's `messages` StudioEvent until `@shared/types` lands it at integration. */
export interface MessagesChangedEvent {
  type: 'messages'
  task_id: string
  node_id?: string
}

/**
 * Reasons where the composer accepted the prompt and it still never reached the agent. Every other
 * reason was already surfaced inline by `composer-send.ts`, so it must not double-surface here.
 */
const SILENT_LOSS_COPY: Record<string, string> = {
  not_in_session_log: '未送达 Agent',
  kernel_restart: '重启中断，未送达',
}

const PREVIEW_MAX_CHARS = 28

/** Widens `StudioEvent` locally until `@shared/types` lands `messages` at integration. */
export type RendererStudioEvent = StudioEvent | MessagesChangedEvent

export const isMessagesChangedEvent = (event: RendererStudioEvent): event is MessagesChangedEvent =>
  event.type === 'messages'

/** Re-query on task-wide events (`node_id` absent) and on events for the open node only. */
export const shouldRefreshUnconfirmed = (
  event: MessagesChangedEvent,
  activeNodeId: string
): boolean => !event.node_id || event.node_id === activeNodeId

export const isSilentLossMessage = (message: UnconfirmedUserMessage): boolean =>
  message.reason !== null && Object.hasOwn(SILENT_LOSS_COPY, message.reason)

/** Oldest-first silent-loss rows for one node; `message.unconfirmed` already returns oldest-first. */
export const selectSilentLossMessages = (
  messages: readonly UnconfirmedUserMessage[],
  nodeId: string
): UnconfirmedUserMessage[] =>
  messages.filter((message) => message.node_id === nodeId && isSilentLossMessage(message))

/** Single-line preview so the notice stays one terse row even in the narrowest chat column. */
export const summarizeUnconfirmedBody = (body: string): string => {
  const firstLine = body.trim().split('\n')[0]?.trim() ?? ''
  if (!firstLine) return '（空消息）'
  if (firstLine.length <= PREVIEW_MAX_CHARS) return firstLine
  return `${firstLine.slice(0, PREVIEW_MAX_CHARS)}…`
}

export const describeSilentLoss = (message: UnconfirmedUserMessage): string => {
  if (!message.reason || !Object.hasOwn(SILENT_LOSS_COPY, message.reason)) return '未送达 Agent'
  return SILENT_LOSS_COPY[message.reason] ?? '未送达 Agent'
}
