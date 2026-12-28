import {
  DEFAULT_STOP_TIMEOUT_MS,
  type InterruptCapability,
  type InterruptOutcome,
  resolveInterruptCapability,
} from '../shared/interrupt.ts'
import type {
  NodeInputWriter,
  SubmitPromptNowOptions,
  SubmitPromptNowResult,
} from './input-writer.ts'
import type { PtyReadinessMonitor } from './pty-readiness.ts'
import {
  type DeferredPrompt,
  FLUSH_AFTER_SUBMIT_MS,
  hasUnsubmittedDraft,
  INTERRUPT_RECHECK_MS,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'
import { StudioRpcError, userTypingError } from './rpc-error.ts'

const SETTLE_POLL_MS = 60
const UNKNOWN_CLI_SETTLE_MS = 500
const CONDITIONAL_STOP_RETRY_MS = 1500
// A just-submitted turn may not have painted its busy frame yet: wait briefly for explicit busy
// evidence before sending Ctrl-S (longer) or Esc (shorter, so finished fast turns get no Esc).
export const RECENT_SUBMIT_BUSY_MS = 800
const FAST_TURN_GRACE_MS = 200

export type UrgentAction = 'steered' | 'interrupted' | 'submitted' | 'blocked'
export type QueuedReason =
  | 'user_typing'
  | 'interaction_blocked'
  | 'pasted_before_blocker'
  | 'still_busy'
  | 'preempted'

export interface SubmitPromptOutcome {
  delivery: 'delivered' | 'queued'
  action?: UrgentAction
  reason?: QueuedReason
  // True once bytes reached the PTY (native CLI queue fallback or unsubmitted paste before a
  // dialog), so Studio must not blindly re-defer and duplicate the prompt.
  written?: boolean
}

export interface UrgentSubmitOptions {
  direct?: boolean
  readyTimeoutMs?: number
  strictReady?: boolean
  settleMs?: number
  verifySubmit?: boolean | 'owned'
  onSending?: () => void
  onBlockerChange?: (reason: string | null) => void
  onDelivered?: () => void
  onFailed?: (error: unknown) => void
  onOutcome?: (outcome: SubmitPromptOutcome) => void
}

interface UrgentDeferredQueue {
  defer: (
    liveNode: LiveNode,
    text: string,
    callbacks: Omit<DeferredPrompt, 'text'>,
    reason: QueuedReason,
    delayMs: number | null
  ) => 'queued'
  scheduleFlush: (nodeId: string, delayMs: number) => void
}

export interface UrgentInputHost {
  live: LiveNodeLookup
  deferred: UrgentDeferredQueue
  readiness: Pick<PtyReadinessMonitor, 'evaluateScreenStatus' | 'scheduleQuietCheck'>
  isUserTyping: (nodeId: string) => boolean
  markSubmitted: (nodeId: string, liveNode: LiveNode) => void
}

type ScreenState = ReturnType<NodeInputWriter['screenState']>

export const pastedBeforeBlockerError = (): StudioRpcError =>
  new StudioRpcError('已贴未提交，请检查终端', { code: 'pasted_before_blocker' })

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export const isRecentlySubmitted = (liveNode: LiveNode): boolean =>
  liveNode.status === 'running' &&
  liveNode.lastSubmitAt > 0 &&
  Date.now() - liveNode.lastSubmitAt < RECENT_SUBMIT_BUSY_MS

const isBusyState = (liveNode: LiveNode, state: ScreenState): boolean =>
  !state.blocker &&
  (state.busy || (!state.ready && liveNode.status === 'running' && liveNode.lastSubmitAt > 0))

const isLive = (live: LiveNodeLookup, liveNode: LiveNode): boolean =>
  isCurrentLiveNode(live, liveNode) && !liveNode.userStopped

const usesNonEnterSteer = (capability: InterruptCapability): boolean =>
  capability.busy_delivery === 'steer' && (capability.steer_keys ?? '\r') !== '\r'

const waitForSettled = async (
  live: LiveNodeLookup,
  liveNode: LiveNode,
  timeoutMs: number
): Promise<'ready' | 'blocked' | 'busy' | 'timeout'> => {
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, timeoutMs)
  const hasPromptRule = Boolean(liveNode.capabilities?.prompt_ready)
  while (isLive(live, liveNode)) {
    const state = await liveNode.writer.settledScreenState()
    if (state.blocker) return 'blocked'
    if (state.ready && !state.busy) return 'ready'
    const elapsed = Date.now() - startedAt
    if (!hasPromptRule && !state.busy && elapsed >= UNKNOWN_CLI_SETTLE_MS) return 'ready'
    if (Date.now() >= deadline) return state.busy ? 'busy' : 'timeout'
    await sleep(SETTLE_POLL_MS)
  }
  throw new Error('Agent is not running; start it first')
}

const waitForBusyEvidence = async (
  live: LiveNodeLookup,
  liveNode: LiveNode,
  maxMs: number
): Promise<ScreenState> => {
  const deadline = Date.now() + maxMs
  let state = await liveNode.writer.settledScreenState()
  while (isLive(live, liveNode) && !state.busy && !state.blocker && Date.now() < deadline) {
    await sleep(40)
    state = await liveNode.writer.settledScreenState()
  }
  return state
}

const blockedOutcome = (
  options: UrgentSubmitOptions,
  blocker: string | null
): SubmitPromptOutcome => {
  options.onBlockerChange?.(blocker)
  return { delivery: 'queued', action: 'blocked', reason: 'interaction_blocked', written: false }
}

const draftOutcome = (): SubmitPromptOutcome => ({
  delivery: 'queued',
  reason: 'user_typing',
  written: false,
})

const hasUrgentDraft = (liveNode: LiveNode, screen?: ScreenState): boolean =>
  hasUnsubmittedDraft(liveNode) || liveNode.writer.hasVisibleDraft(screen)

const mapBlockedSubmit = (
  options: UrgentSubmitOptions,
  result: SubmitPromptNowResult
): SubmitPromptOutcome => {
  if (!result.pasted && result.blockedBy === 'user_typing') return draftOutcome()
  if (!result.pasted) return blockedOutcome(options, result.blockedBy)
  options.onBlockerChange?.(result.blockedBy)
  return {
    delivery: 'queued',
    action: 'blocked',
    reason: 'pasted_before_blocker',
    written: true,
  }
}

const writeUrgentPrompt = (
  liveNode: LiveNode,
  text: string,
  options: UrgentSubmitOptions,
  resolveSubmitKey?: SubmitPromptNowOptions['resolveSubmitKey']
): Promise<SubmitPromptNowResult> =>
  liveNode.writer.submitPromptNow(text, {
    guardBlocker: true,
    verifySubmit: options.verifySubmit,
    resolveSubmitKey,
    beforePaste: (screen) => {
      options.onBlockerChange?.(null)
      options.onSending?.()
      return hasUrgentDraft(liveNode, screen) ? 'user_typing' : null
    },
  })

const submitNow = async (
  liveNode: LiveNode,
  text: string,
  options: UrgentSubmitOptions,
  markSubmitted: () => void,
  action: 'interrupted' | 'submitted'
): Promise<SubmitPromptOutcome> => {
  const result = await writeUrgentPrompt(liveNode, text, options)
  if (result.blockedBy && !result.submitted) return mapBlockedSubmit(options, result)
  markSubmitted()
  return { delivery: 'delivered', action, written: true }
}

const steerBusy = async (
  live: LiveNodeLookup,
  liveNode: LiveNode,
  capability: InterruptCapability,
  text: string,
  options: UrgentSubmitOptions,
  markSubmitted: () => void
): Promise<SubmitPromptOutcome> => {
  const steerKeys = capability.steer_keys ?? '\r'
  const needsExplicitBusy = usesNonEnterSteer(capability)
  let steered = false
  const result = await writeUrgentPrompt(liveNode, text, options, async (screen) => {
    let state = screen
    // Full-screen TUIs can drop the spinner for a frame while redrawing (e.g. Kimi switching
    // from its moon spinner to "Working for Ns"); re-check briefly before downgrading to Enter.
    if (needsExplicitBusy && !state.busy && liveNode.status === 'running') {
      state = await waitForBusyEvidence(live, liveNode, 300)
      if (state.blocker) return ''
    }
    if (!isLive(live, liveNode)) return ''
    // Non-Enter steer chords (e.g. Ctrl-S) require explicit busy evidence so the TUI is
    // definitely in raw mode (no IXON XOFF risk) and still mid-turn.
    steered = needsExplicitBusy ? state.busy : isBusyState(liveNode, state)
    return steered ? steerKeys : '\r'
  })
  if (result.blockedBy && !result.submitted) return mapBlockedSubmit(options, result)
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
  const stopTurn = async () => {
    if (await writer.sendInterruptKeys(capability, (screen) => !hasUrgentDraft(liveNode, screen))) {
      return null
    }
    if (!isLive(live, liveNode)) throw new Error('Agent is not running; start it first')
    return hasUrgentDraft(liveNode)
      ? draftOutcome()
      : blockedOutcome(options, writer.currentBlocker())
  }
  const stoppedBy = await stopTurn()
  if (stoppedBy) return stoppedBy
  let settled = await waitForSettled(live, liveNode, timeoutMs)
  // A first Esc may only dismiss an autocomplete popup, overlay, or shell mode while the turn keeps
  // running. Retry once only if the screen is busy right now, never against an idle prompt.
  if (settled === 'busy' && capability.stop_keys.length === 1) {
    const current = await writer.settledScreenState()
    if (current.blocker) return blockedOutcome(options, current.blocker)
    if (current.busy) {
      const retryBlockedBy = await stopTurn()
      if (retryBlockedBy) return retryBlockedBy
      settled = await waitForSettled(live, liveNode, CONDITIONAL_STOP_RETRY_MS)
    } else {
      settled = current.ready ? 'ready' : 'timeout'
    }
  }
  if (settled === 'blocked') return blockedOutcome(options, writer.currentBlocker())
  if (settled === 'ready' || settled === 'timeout') {
    return submitNow(liveNode, text, options, markSubmitted, 'interrupted')
  }
  // Turn did not stop within the bounded wait: hand the message to the CLI's own queue so it is
  // never lost, and report queued/still_busy instead of claiming a successful interrupt.
  const fallback = await writeUrgentPrompt(liveNode, text, { ...options, verifySubmit: false })
  if (fallback.blockedBy) return mapBlockedSubmit(options, fallback)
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
      let state = await writer.settledScreenState()
      if (!isLive(live, liveNode)) throw new Error('Agent is not running; start it first')
      if (state.blocker || liveNode.hasUnsubmittedPaste) {
        return blockedOutcome(options, state.blocker ?? '已贴未提交，请检查终端')
      }
      if (hasUrgentDraft(liveNode, state)) return draftOutcome()

      if (!state.busy && isRecentlySubmitted(liveNode)) {
        state = await waitForBusyEvidence(
          live,
          liveNode,
          usesNonEnterSteer(capability) ? RECENT_SUBMIT_BUSY_MS : FAST_TURN_GRACE_MS
        )
        if (!isLive(live, liveNode)) throw new Error('Agent is not running; start it first')
        if (state.blocker) return blockedOutcome(options, state.blocker)
      }

      if (!state.busy && state.ready) {
        return await submitNow(liveNode, text, options, markSubmitted, 'submitted')
      }

      if (!isBusyState(liveNode, state)) {
        const settled = state.ready
          ? 'ready'
          : await waitForSettled(live, liveNode, options.readyTimeoutMs ?? 8000)
        if (settled === 'blocked') return blockedOutcome(options, writer.currentBlocker())
        if (settled === 'ready' || settled === 'timeout') {
          return await submitNow(liveNode, text, options, markSubmitted, 'submitted')
        }
      }
      didInterrupt = true
      if (capability.busy_delivery === 'steer') {
        return await steerBusy(live, liveNode, capability, text, options, markSubmitted)
      }
      return await interruptThenSubmit(live, liveNode, capability, text, options, markSubmitted)
    } finally {
      onFinish(didInterrupt)
    }
  })
}

const flushDeferredIfIdle = (host: UrgentInputHost, liveNode: LiveNode): void => {
  if (liveNode.deferredPrompts.length > 0 && !host.isUserTyping(liveNode.nodeId)) {
    host.deferred.scheduleFlush(liveNode.nodeId, FLUSH_AFTER_SUBMIT_MS)
  }
}

export const submitUrgentPrompt = async (
  host: UrgentInputHost,
  nodeId: string,
  liveNode: LiveNode,
  text: string,
  options: UrgentSubmitOptions
): Promise<'delivered' | 'queued'> => {
  const deferredOptions = { ...options, protectVisibleDraft: true }
  if (hasUnsubmittedDraft(liveNode)) {
    if (options.direct) throw userTypingError()
    return host.deferred.defer(liveNode, text, deferredOptions, 'user_typing', null)
  }
  liveNode.writer.preemptWaits()
  const outcome = await deliverUrgentPrompt({
    live: host.live,
    liveNode,
    text,
    options,
    markSubmitted: () => host.markSubmitted(nodeId, liveNode),
    onFinish: (didInterrupt) => {
      if (!isLive(host.live, liveNode)) return
      if (didInterrupt) host.readiness.scheduleQuietCheck(liveNode, INTERRUPT_RECHECK_MS)
      flushDeferredIfIdle(host, liveNode)
    },
  })
  if (outcome.delivery === 'queued' && !outcome.written) {
    if (options.direct && outcome.reason === 'user_typing') throw userTypingError()
    return host.deferred.defer(
      liveNode,
      text,
      deferredOptions,
      outcome.reason ?? 'interaction_blocked',
      500
    )
  }
  options.onOutcome?.(outcome)
  if (outcome.reason === 'pasted_before_blocker') options.onFailed?.(pastedBeforeBlockerError())
  return outcome.delivery
}

export const interruptLiveNode = async (
  host: UrgentInputHost,
  nodeId: string
): Promise<InterruptOutcome> => {
  const liveNode = host.live.get(nodeId)
  if (!liveNode || liveNode.userStopped) return 'not_running'
  liveNode.writer.preemptWaits()
  // Esc stops the running turn but keeps composer text, so draft/typing tracking stays intact
  // (clearing userTyping here would let queued prompts overwrite a half-typed draft like `/mod`).
  const outcome = await liveNode.writer.interrupt({
    assumeBusy: () => isRecentlySubmitted(liveNode),
    hasRunningTurn: () => liveNode.status === 'running' && liveNode.lastSubmitAt > 0,
  })
  if (!isLive(host.live, liveNode)) return 'not_running'
  host.readiness.evaluateScreenStatus(nodeId, liveNode, 'quiet')
  host.readiness.scheduleQuietCheck(liveNode, INTERRUPT_RECHECK_MS)
  if (outcome !== 'blocked') flushDeferredIfIdle(host, liveNode)
  return outcome
}
