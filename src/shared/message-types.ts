export type MessageKind = 'user' | 'send' | 'report' | 'system'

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

export interface UnconfirmedUserMessage {
  message_id: string
  task_id: string
  node_id: string
  body: string
  reason: string | null
  created_at: number
}
