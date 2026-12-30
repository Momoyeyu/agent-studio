import type { StudioEvent, UnconfirmedUserMessage } from '../../shared/types.ts'

export type { UnconfirmedUserMessage } from '../../shared/types.ts'

type MessagesChangedEvent = Extract<StudioEvent, { type: 'messages' }>

const SILENT_LOSS_COPY: Record<string, string> = {
  not_in_session_log: '未送达 Agent',
  kernel_restart: '重启中断，未送达',
}

const PREVIEW_MAX_CHARS = 28

export const isMessagesChangedEvent = (event: StudioEvent): event is MessagesChangedEvent =>
  event.type === 'messages'

export const shouldRefreshUnconfirmed = (
  event: MessagesChangedEvent,
  activeNodeId: string
): boolean => !event.node_id || event.node_id === activeNodeId

export const isSilentLossMessage = (message: UnconfirmedUserMessage): boolean =>
  message.reason !== null && Object.hasOwn(SILENT_LOSS_COPY, message.reason)

export const selectSilentLossMessages = (
  messages: readonly UnconfirmedUserMessage[],
  nodeId: string
): UnconfirmedUserMessage[] =>
  messages.filter((message) => message.node_id === nodeId && isSilentLossMessage(message))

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
