export type ChatItemKind = 'user' | 'assistant' | 'thinking' | 'tool_call' | 'system'

export type ChatToolStatus = 'running' | 'done' | 'error'

export interface ChatToolCallInfo {
  name: string
  summary: string
  status: ChatToolStatus
  input_excerpt?: string
  output_tail?: string
}

export interface ChatDeliveryInfo {
  from: string
  from_id: string | null
  kind: 'send' | 'report' | 'user' | 'system'
  body: string
}

export interface ChatOutgoingMessageInfo {
  message_id: string | null
  to: string
  to_id: string | null
  kind: 'send' | 'report'
  body: string
  delivery: 'pending' | 'delivered' | 'failed' | null
}

export type ChatDividerKind = 'compact' | 'summary'

export interface ChatDividerInfo {
  kind: ChatDividerKind
}

export interface ChatErrorInfo {
  title: string
  detail?: string
}

export interface ChatTimelineItem {
  id: string
  segment_id: string
  seq: number
  kind: ChatItemKind
  created_at: number | null
  text: string
  tool?: ChatToolCallInfo
  deliveries?: ChatDeliveryInfo[]
  outgoing?: ChatOutgoingMessageInfo
  divider?: ChatDividerInfo
  error?: ChatErrorInfo
  group_id?: string
  turn_role?: 'final' | 'process'
  truncated?: boolean
  original_bytes?: number
}

export type ChatSessionSegmentKind =
  | 'launch'
  | 'handoff'
  | 'clear'
  | 'compact'
  | 'resume'
  | 'return'

export interface ChatSessionSegment {
  id: string
  node_id: string
  task_id: string
  seq: number
  kind: ChatSessionSegmentKind
  preset_id: string
  base_preset_id: string | null
  session_id: string | null
  cwd: string
  from_preset_id: string | null
  note: string | null
  started_at: number
  ended_at: number | null
}

export type ChatCapability = 'jsonl' | 'waiting' | 'terminal_fallback' | 'unsupported'

export interface ChatHistoryPage {
  node_id: string
  items: ChatTimelineItem[]
  has_more: boolean
  oldest_seq: number | null
}

export interface ChatSubscribeResult {
  node_id: string
  capability: ChatCapability
  reason?: string
  segments: ChatSessionSegment[]
  page: ChatHistoryPage
  fallback_screen?: string
}

export interface ChatDeltaEvent {
  type: 'chat_delta'
  node_id: string
  task_id: string
  items: ChatTimelineItem[]
  segments?: ChatSessionSegment[]
  history?: Pick<ChatHistoryPage, 'oldest_seq' | 'has_more'>
  capability?: ChatCapability
  fallback_screen?: string
}

export interface ChatResetEvent {
  type: 'chat_reset'
  node_id: string
  task_id: string
  reason: 'handoff' | 'return' | 'compact' | 'truncated'
  segment: ChatSessionSegment
}
