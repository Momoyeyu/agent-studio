export type MessageKind = 'user' | 'send' | 'report' | 'system'

/**
 * `pending`: queued in Studio, nothing written to the PTY yet.
 * `unconfirmed`: bytes written to the PTY, submit not verified (direct user prompts).
 * `delivered`: verified — owned submit confirmed, or the turn was observed in the session log.
 * `failed`: known not to have reached the agent.
 */
export type MessageDelivery = 'pending' | 'unconfirmed' | 'delivered' | 'failed'

export interface StudioMessage {
  id: string
  task_id: string
  from_node_id: string | null
  to_node_id: string
  kind: MessageKind
  body: string
  delivery: MessageDelivery
  delivery_reason?: string | null
  created_at: number
  delivered_at: number | null
}

/** A direct user prompt that is known not to have landed and awaits an explicit user decision. */
export interface UnconfirmedUserMessage {
  message_id: string
  task_id: string
  node_id: string
  body: string
  /** `not_in_session_log` and `kernel_restart` are silent losses; other values are send-time codes. */
  reason: string | null
  created_at: number
}
