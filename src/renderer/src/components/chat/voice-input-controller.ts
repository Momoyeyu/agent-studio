import type { VoiceStateEvent, VoiceStatus } from '../../../../shared/voice.ts'
import type { AgentStudioBridge } from '../../bridge/host-bridge.ts'
import { parseVoiceError } from '../../bridge/tauri-host.ts'
import { type ImeKeyEventLike, isImeComposingKey } from '../ime-guard.ts'
import {
  createVoiceSessionState,
  reportVoiceError,
  type VoiceSessionState,
  type VoiceStartAttempt,
  type VoiceToastSink,
} from './voice-input-lifetime.ts'
import {
  runVoicePolish,
  type VoicePolishOutcome,
  type VoicePolishRunnerDeps,
} from './voice-polish-runner.ts'

export { type VoiceToastSink, voiceErrorToast } from './voice-input-lifetime.ts'

/** Local UI phase: `starting` covers the async gap before `host_voice_start` resolves. */
export type VoiceInputPhase = VoiceStatus | 'starting' | 'polishing'

export interface VoiceInputSnapshot {
  readonly phase: VoiceInputPhase
  readonly elapsedMs: number
  readonly level: number
  /** Live provisional transcript; non-empty only while `phase === 'recording'`. */
  readonly partialText: string
}

export type VoiceBridge = Pick<
  AgentStudioBridge,
  'voiceGetState' | 'voiceStart' | 'voiceStop' | 'voiceCancel' | 'onVoiceState'
>

export interface VoiceInputDeps<TRange> {
  bridge: VoiceBridge
  isDisabled: () => boolean
  captureCaret: () => TRange | null
  insertTranscript: (text: string, caret: TRange | null) => void
  /** Pushes provisional transcript updates (`''` clears) to the composer's provisional span. */
  setPartialText: (text: string, caret: TRange | null) => void
  toast: VoiceToastSink
  /** Optional post-stop LLM polish; omitted commits raw ASR with no `polishing` phase. */
  polish?: VoicePolishRunnerDeps
  /** Optional per-node raw/polished retention; cleared on dictation start and dispose. */
  revert?: {
    retain: (raw: string, polished: string) => void
    clear: () => void
  }
}

export interface VoiceEscapeEvent extends ImeKeyEventLike {
  defaultPrevented?: boolean
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}

const IDLE_SNAPSHOT: VoiceInputSnapshot = { phase: 'idle', elapsedMs: 0, level: 0, partialText: '' }

export const EMPTY_TRANSCRIPT_TOAST = '没有识别到语音内容'

/** Non-blocking notice after a capped recording commits through the normal Stop + polish flow. */
export const CAP_REACHED_TOAST = '已达 2 分钟录音上限，已转写当前内容，点击麦克风继续'

/** Compact `m:ss` elapsed label for the recording pill. */
export const formatVoiceElapsed = (elapsedMs: number): string => {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  return `${minutes}:${String(totalSeconds % 60).padStart(2, '0')}`
}

const isEscapeKey = (event: VoiceEscapeEvent): boolean =>
  event.key === 'Escape' && !isImeComposingKey(event) && !event.defaultPrevented

/** Escape cancels an active/starting recording unless IME or an overlay (e.g. `@` picker) owns it. */
export const shouldCancelRecordingOnEscape = (
  event: VoiceEscapeEvent,
  context: { readonly phase: VoiceInputPhase; readonly overlayOpen: boolean }
): boolean =>
  (context.phase === 'recording' || context.phase === 'starting') &&
  !context.overlayOpen &&
  isEscapeKey(event)

/** Escape skips an in-flight polish (committing raw ASR) unless modified, IME, or overlay-owned. */
export const shouldSkipPolishOnEscape = (
  event: VoiceEscapeEvent,
  context: { readonly phase: VoiceInputPhase; readonly overlayOpen: boolean }
): boolean =>
  context.phase === 'polishing' &&
  !context.overlayOpen &&
  isEscapeKey(event) &&
  !(event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)

const createVoiceStore = () => {
  let snapshot: VoiceInputSnapshot = IDLE_SNAPSHOT
  let sessionId: string | null = null
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    getSessionId: () => sessionId,
    setSessionId: (next: string | null) => {
      sessionId = next
    },
    emit: (next: VoiceInputSnapshot) => {
      if (
        snapshot.phase === next.phase &&
        snapshot.elapsedMs === next.elapsedMs &&
        snapshot.level === next.level &&
        snapshot.partialText === next.partialText
      ) {
        return
      }
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

type VoiceStore = ReturnType<typeof createVoiceStore>

/** Pushes `next` to the provisional span only when it differs from the current snapshot. */
const syncPartial = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>,
  next: string
) => {
  if (store.getSnapshot().partialText === next) return
  deps.setPartialText(next, next ? session.caret : null)
}

// Unconditional: `transcribing` zeroes `snapshot.partialText` while the span stays on screen, so
// routing teardown through `syncPartial` would no-op and strand the span in the composer.
const clearPartial = <TRange>(deps: VoiceInputDeps<TRange>) => {
  deps.setPartialText('', null)
}

const resetVoice = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  session.revision += 1
  session.lastEndedId = store.getSessionId() ?? session.lastEndedId
  store.setSessionId(null)
  session.startAttempt = null
  session.stopping = false
  clearPartial(deps)
  session.caret = null
  store.emit(IDLE_SNAPSHOT)
}

// Keeps the provisional span visible during the final decode and optional polish (up to seconds on
// long dictation) so the composer never blanks, and finalize replaces the span at its DOM position.
const emitPendingPhase = (store: VoiceStore, phase: 'transcribing' | 'polishing') => {
  store.emit({ ...store.getSnapshot(), phase, level: 0, partialText: '' })
}

const cancelHostSession = (bridge: VoiceBridge, id: string) => {
  void bridge.voiceCancel(id).catch(() => undefined)
}

const applyHostState = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>,
  event: VoiceStateEvent
) => {
  // A local stop owns both the final transcript and its error. The native
  // idle event is emitted before the command settles, sometimes by seconds.
  if (session.disposed || session.stopping) return
  const activeId = store.getSessionId()
  const attempt = session.startAttempt
  if (!activeId && !attempt) {
    // Only mount hydration can adopt a recording without a local Start.
    if (event.status === 'idle') session.revision += 1
    return
  }
  if (activeId && event.sessionId && event.sessionId !== activeId) return
  if (!activeId && event.sessionId && event.sessionId === session.lastEndedId) return
  if (attempt && event.sessionId) {
    attempt.sessionId = event.sessionId
    store.setSessionId(event.sessionId)
  }
  if (event.status === 'idle' || event.error) {
    resetVoice(deps, store, session)
    if (event.error) reportVoiceError(deps.toast, event.error)
    return
  }
  if (attempt?.stopRequested) return
  if (event.status === 'transcribing') {
    emitPendingPhase(store, 'transcribing')
    return
  }
  syncPartial(deps, store, session, event.partialText)
  store.emit({
    phase: 'recording',
    elapsedMs: event.elapsedMs,
    level: event.level,
    partialText: event.partialText,
  })
  // The host holds capture at the 2-minute cap and keeps ticking until the renderer stops normally.
  if (event.capReached) requestVoiceStop(deps, store, session)
}

const runVoiceStop = async <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  const activeId = store.getSessionId()
  const { revision } = session
  if (session.disposed || session.stopping || !activeId) return
  session.stopping = true
  emitPendingPhase(store, 'transcribing')
  try {
    const transcript = await deps.bridge.voiceStop(activeId)
    if (session.disposed || session.revision !== revision) return
    if (!transcript.text.trim()) {
      deps.toast.info(transcript.capReached ? CAP_REACHED_TOAST : EMPTY_TRANSCRIPT_TOAST)
      return
    }
    let outcome: VoicePolishOutcome = {
      text: transcript.text,
      raw: transcript.text,
      polished: false,
    }
    if (deps.polish) {
      emitPendingPhase(store, 'polishing')
      const handle = runVoicePolish(transcript.text, deps.polish)
      session.skipPolish = handle.skip
      outcome = await handle.promise
      if (session.skipPolish === handle.skip) session.skipPolish = null
      if (session.disposed || session.revision !== revision) return
    }
    deps.insertTranscript(outcome.text, session.caret)
    if (outcome.polished) deps.revert?.retain(outcome.raw, outcome.text)
    if (transcript.capReached) deps.toast.info(CAP_REACHED_TOAST)
  } catch (err) {
    if (session.disposed || session.revision !== revision) return
    reportVoiceError(deps.toast, parseVoiceError(err))
  } finally {
    if (session.revision === revision) resetVoice(deps, store, session)
  }
}

/**
 * Shared Stop entry point for a manual Stop click and the host's 2-minute cap. `session.stopping`
 * (set synchronously by `runVoiceStop`) and `attempt.stopRequested` keep repeated 10 Hz cap ticks
 * and a racing manual Stop from ever calling `voiceStop` twice.
 */
const requestVoiceStop = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  // An early recording event does not mean the device can be stopped yet.
  if (session.startAttempt) {
    session.startAttempt.stopRequested = true
    emitPendingPhase(store, 'transcribing')
    return
  }
  void runVoiceStop(deps, store, session)
}

const runVoiceStart = async <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  if (session.disposed || store.getSnapshot().phase !== 'idle' || deps.isDisabled()) return
  deps.revert?.clear()
  const attempt: VoiceStartAttempt = { sessionId: null, stopRequested: false }
  session.startAttempt = attempt
  session.revision += 1
  session.caret = deps.captureCaret()
  store.emit({ ...IDLE_SNAPSHOT, phase: 'starting' })
  try {
    const { sessionId } = await deps.bridge.voiceStart()
    if (session.startAttempt !== attempt) {
      // A known id was already cancelled or ended. A newly revealed id still needs releasing.
      if (attempt.sessionId !== sessionId) cancelHostSession(deps.bridge, sessionId)
      return
    }
    session.startAttempt = null
    store.setSessionId(sessionId)
    if (attempt.stopRequested) {
      void runVoiceStop(deps, store, session)
      return
    }
    if (attempt.sessionId !== sessionId) {
      if (attempt.sessionId) clearPartial(deps)
      store.emit({ ...IDLE_SNAPSHOT, phase: 'recording' })
    }
  } catch (err) {
    if (session.startAttempt !== attempt) return
    resetVoice(deps, store, session)
    reportVoiceError(deps.toast, parseVoiceError(err))
  }
}

const cancelVoiceSession = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  if (session.disposed || session.stopping) return
  const activeId = store.getSessionId()
  if (!activeId && !session.startAttempt) return
  resetVoice(deps, store, session)
  if (activeId) cancelHostSession(deps.bridge, activeId)
}

/**
 * Abandons an in-flight dictation without inserting anything, even once `voiceStop` has begun.
 * Used when the user deletes the provisional span during `transcribing`/`polishing`: bumping the
 * session revision makes `runVoiceStop` drop its transcript, and any in-flight polish is aborted.
 */
const discardPendingVoice = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  if (session.disposed || store.getSnapshot().phase === 'idle') return
  const activeId = store.getSessionId()
  const wasStopping = session.stopping
  session.skipPolish?.()
  session.skipPolish = null
  resetVoice(deps, store, session)
  // Once `voiceStop` is in flight the host session already ended; only release a still-live mic.
  if (activeId && !wasStopping) cancelHostSession(deps.bridge, activeId)
}

const hydrateVoiceState = async <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  const { revision } = session
  try {
    const state = await deps.bridge.voiceGetState()
    if (session.disposed || session.revision !== revision) return
    if (state.status === 'idle' || !state.sessionId || state.sessionId === session.lastEndedId)
      return
    if (session.startAttempt || store.getSessionId()) return
    store.setSessionId(state.sessionId)
    applyHostState(deps, store, session, state)
  } catch {
    // Host voice commands are unavailable (e.g. non-Tauri preview); stay idle.
  }
}

/**
 * Single-flight voice session state machine. Owns no React or DOM state: caret capture, provisional
 * partial rendering and transcript insertion are injected, so the composer decides where text
 * lands and `send()` is never reachable from here.
 */
export const createVoiceInputController = <TRange>(deps: VoiceInputDeps<TRange>) => {
  const store = createVoiceStore()
  const session = createVoiceSessionState<TRange>()
  let unsubscribe: (() => void) | null = null

  return {
    subscribe: store.subscribe,
    getSnapshot: store.getSnapshot,
    mount: () => {
      session.disposed = false
      unsubscribe = deps.bridge.onVoiceState((event) => applyHostState(deps, store, session, event))
      void hydrateVoiceState(deps, store, session)
    },
    dispose: () => {
      session.disposed = true
      session.skipPolish?.()
      session.skipPolish = null
      deps.revert?.clear()
      unsubscribe?.()
      unsubscribe = null
      const activeId = store.getSessionId()
      if (activeId) cancelHostSession(deps.bridge, activeId)
      resetVoice(deps, store, session)
    },
    toggle: () => {
      const { phase } = store.getSnapshot()
      if (phase === 'idle') return void runVoiceStart(deps, store, session)
      if (phase !== 'recording') return
      requestVoiceStop(deps, store, session)
    },
    cancel: () => cancelVoiceSession(deps, store, session),
    discard: () => discardPendingVoice(deps, store, session),
    skipPolish: () => session.skipPolish?.(),
  }
}
