import {
  DEFAULT_STOP_TIMEOUT_MS,
  type InterruptCapability,
  resolveInterruptCapability,
} from '../shared/interrupt.ts'
import { isCurrentLiveNode, type LiveNode, type LiveNodeLookup } from './pty-types.ts'

const SETTLE_POLL_MS = 80
const UNKNOWN_CLI_SETTLE_MS = 500
const CONDITIONAL_STOP_RETRY_MS = 1500
// Right after a submit the CLI may not have painted its busy frame yet; treat a just-submitted
// running node as busy so an immediate interrupt does not mistake the stale composer for idle.
export const RECENT_SUBMIT_BUSY_MS = 800

export type UrgentAction = 'steered' | 'interrupted' | 'submitted' | 'blocked'
export type QueuedReason = 'user_typing' | 'interaction_blocked' | 'still_busy' | 'preempted'

export interface SubmitPromptOutcome {
  delivery: 'delivered' | 'queued'
  action?: UrgentAction
  reason?: QueuedReason
  // True once bytes reached the PTY (e.g. native CLI queue fallback), so Studio must not re-defer.
  written?: boolean
}

export interface UrgentSubmitOptions {
  readyTimeoutMs?: number
  verifySubmit?: boolean
  onSending?: () => void
  onBlockerChange?: (reason: string | null) => void
}

interface ScreenState {
  prompt: { label: string } | null
  busy: boolean
  ready: boolean
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export const isRecentlySubmitted = (liveNode: LiveNode): boolean =>
  liveNode.status === 'running' &&
  liveNode.lastSubmitAt > 0 &&
  Date.now() - liveNode.lastSubmitAt < RECENT_SUBMIT_BUSY_MS

const isBusyState = (
  liveNode: LiveNode,
  state: ScreenState,
  includeRecentSubmit = false
): boolean =>
  !state.prompt &&
  (state.busy ||
    (!state.ready && liveNode.status === 'running') ||
    (includeRecentSubmit && isRecentlySubmitted(liveNode)))

const isLive = (live: LiveNodeLookup, liveNode: LiveNode): boolean =>
  isCurrentLiveNode(live, liveNode) && !liveNode.userStopped

const waitForSettled = async (
  live: LiveNodeLookup,
  liveNode: LiveNode,
  timeoutMs: number
): Promise<'ready' | 'blocked' | 'busy' | 'timeout'> => {
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, timeoutMs)
  const hasPromptRule = Boolean(liveNode.capabilities?.prompt_ready)
  let everBusy = false
  while (isLive(live, liveNode)) {
    const state = liveNode.writer.screenState()
    if (state.prompt) return 'blocked'
    if (state.ready && !state.busy) return 'ready'
    everBusy = everBusy || state.busy
    const elapsed = Date.now() - startedAt
    if (!hasPromptRule && !state.busy && elapsed >= UNKNOWN_CLI_SETTLE_MS) return 'ready'
    if (Date.now() >= deadline) return everBusy ? 'busy' : 'timeout'
    await sleep(SETTLE_POLL_MS)
  }
  throw new Error('Agent is not running; start it first')
}

const blockedOutcome = (
  options: UrgentSubmitOptions,
  blocker: string | null
): SubmitPromptOutcome => {
  options.onBlockerChange?.(blocker)
  return { delivery: 'queued', action: 'blocked', reason: 'interaction_blocked', written: false }
}

const submitNow = async (
  liveNode: LiveNode,
  text: string,
  options: UrgentSubmitOptions,
  markSubmitted: () => void,
  action: 'interrupted' | 'submitted'
): Promise<SubmitPromptOutcome> => {
  options.onBlockerChange?.(null)
  options.onSending?.()
  const result = await liveNode.writer.submitPromptNow(text, { verifySubmit: options.verifySubmit })
  if (result.blockedBy) return blockedOutcome(options, result.blockedBy)
  markSubmitted()
  return { delivery: 'delivered', action, written: true }
}

const steerBusy = async (
  liveNode: LiveNode,
  capability: InterruptCapability,
  text: string,
  options: UrgentSubmitOptions,
  markSubmitted: () => void
): Promise<SubmitPromptOutcome> => {
  const steerKeys = capability.steer_keys ?? '\r'
  let steered = false
  options.onBlockerChange?.(null)
  options.onSending?.()
  const result = await liveNode.writer.submitPromptNow(text, {
    verifySubmit: options.verifySubmit,
    resolveSubmitKey: () => {
      steered = isBusyState(liveNode, liveNode.writer.screenState())
      return steered ? steerKeys : '\r'
    },
  })
  if (result.blockedBy) return blockedOutcome(options, result.blockedBy)
  markSubmitted()
  return { delivery: 'delivered', action: steered ? 'steered' : 'submitted', written: true }
}

const interruptThenSubmit = async (
  live: LiveNodeLookup,
  liveNode: LiveNode,
  capability: InterruptCapability,
  text: string,
  options: UrgentSubmitOptions,
  markSubmitted: () => void
): Promise<SubmitPromptOutcome> => {
  const { writer } = liveNode
  const timeoutMs = capability.stop_timeout_ms ?? options.readyTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  await writer.sendInterruptKeys(capability)
  let settled = await waitForSettled(live, liveNode, timeoutMs)
  // A first Esc may only dismiss an autocomplete popup, overlay, or shell mode while the turn keeps
  // running. Retry once only while the screen is still busy, never against an idle prompt.
  if (settled === 'busy' && capability.stop_keys.length === 1) {
    await writer.sendInterruptKeys(capability)
    settled = await waitForSettled(live, liveNode, CONDITIONAL_STOP_RETRY_MS)
  }
  if (settled === 'blocked') return blockedOutcome(options, writer.currentBlocker())
  if (settled === 'ready' || settled === 'timeout') {
    return submitNow(liveNode, text, options, markSubmitted, 'interrupted')
  }
  // Turn did not stop within the bounded wait: hand the message to the CLI's own queue so it is
  // never lost, and report queued/still_busy instead of claiming a successful interrupt.
  options.onBlockerChange?.(null)
  options.onSending?.()
  await writer.submitPromptNow(text)
  markSubmitted()
  return { delivery: 'queued', action: 'submitted', reason: 'still_busy', written: true }
}

export const deliverUrgentPrompt = (input: {
  live: LiveNodeLookup
  liveNode: LiveNode
  text: string
  options: UrgentSubmitOptions
  markSubmitted: () => void
  onFinish: (didInterrupt: boolean) => void
}): Promise<SubmitPromptOutcome> => {
  const { live, liveNode, text, options, markSubmitted, onFinish } = input
  const { writer } = liveNode
  return writer.enqueue(async () => {
    if (!isLive(live, liveNode)) {
      throw new Error('Agent is not running; start it first')
    }
    let didInterrupt = false
    try {
      const capability = resolveInterruptCapability(liveNode.capabilities)
      const initial = writer.screenState()
      if (initial.prompt) return blockedOutcome(options, initial.prompt.label)

      if (!isBusyState(liveNode, initial, true)) {
        const settled =
          initial.ready && !isRecentlySubmitted(liveNode)
            ? 'ready'
            : await waitForSettled(live, liveNode, options.readyTimeoutMs ?? 8000)
        if (settled === 'blocked') return blockedOutcome(options, writer.currentBlocker())
        if (settled === 'ready' || settled === 'timeout') {
          return await submitNow(liveNode, text, options, markSubmitted, 'submitted')
        }
      }
      didInterrupt = true
      if (capability.busy_delivery === 'steer') {
        return await steerBusy(liveNode, capability, text, options, markSubmitted)
      }
      return await interruptThenSubmit(live, liveNode, capability, text, options, markSubmitted)
    } finally {
      onFinish(didInterrupt)
    }
  })
}
