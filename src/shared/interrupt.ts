export type BusyDeliveryMode = 'steer' | 'interrupt'

export interface InterruptCapability {
  busy_delivery: BusyDeliveryMode
  stop_keys: string[]
  stop_key_delay_ms?: number
  steer_keys?: string
  stop_timeout_ms?: number
}

export type InterruptOutcome =
  | 'steered'
  | 'interrupted'
  | 'already_idle'
  | 'queued'
  | 'not_running'
  | 'blocked'
  | 'still_busy'

export interface NodeInterruptResult {
  node_id: string
  name: string
  interrupt: InterruptOutcome
  delivery?: MessageDeliveryResult['delivery']
  reason?: string
}

export interface MessageDeliveryResult {
  node_id: string
  name: string
  delivery: 'delivered' | 'queued' | 'failed'
  reason?: string
  interrupt?: InterruptOutcome
  message_id?: string
}

export type SteerQueuedStatus = 'steered' | 'already_delivering' | 'not_queued'

export interface SteerQueuedResult {
  message_id: string
  node_id: string
  status: SteerQueuedStatus
  delivery?: MessageDeliveryResult['delivery']
  reason?: string
  interrupt?: InterruptOutcome
}

export const DEFAULT_STOP_KEY_DELAY_MS = 250
export const DEFAULT_STOP_TIMEOUT_MS = 4000

export const DEFAULT_INTERRUPT_CAPABILITY: InterruptCapability = {
  busy_delivery: 'interrupt',
  stop_keys: ['\u001b'],
}

export const resolveInterruptCapability = (
  capabilities?: { interrupt?: InterruptCapability } | null
): InterruptCapability => capabilities?.interrupt ?? DEFAULT_INTERRUPT_CAPABILITY
