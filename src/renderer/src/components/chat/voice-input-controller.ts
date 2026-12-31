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

export type VoiceInputPhase = VoiceStatus | 'starting' | 'polishing'

export interface VoiceInputSnapshot {
  readonly phase: VoiceInputPhase
  readonly elapsedMs: number
  readonly level: number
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
  insertTranscript: (text: string, caret: TRange | null, raw?: string) => void
  setPartialText: (text: string, caret: TRange | null) => void
  toast: VoiceToastSink
  polish?: VoicePolishRunnerDeps
  onPolishOutcome?: (outcome: VoicePolishOutcome) => void
  clearRevert?: () => void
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

export const formatVoiceElapsed = (elapsedMs: number): string => {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  return `${minutes}:${String(totalSeconds % 60).padStart(2, '0')}`
}

const isEscapeKey = (event: VoiceEscapeEvent): boolean =>
  event.key === 'Escape' && !isImeComposingKey(event) && !event.defaultPrevented

export const shouldCancelRecordingOnEscape = (
  event: VoiceEscapeEvent,
  context: { readonly phase: VoiceInputPhase; readonly overlayOpen: boolean }
): boolean =>
  (context.phase === 'recording' || context.phase === 'starting') &&
  !context.overlayOpen &&
  isEscapeKey(event)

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

const syncPartial = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>,
  next: string
) => {
  if (store.getSnapshot().partialText === next) return
  deps.setPartialText(next, next ? session.caret : null)
}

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
  if (session.disposed || session.stopping) return
  const activeId = store.getSessionId()
  const attempt = session.startAttempt
  if (!activeId && !attempt) {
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
      deps.toast.info(EMPTY_TRANSCRIPT_TOAST)
      return
    }
    let outcome: VoicePolishOutcome = {
      text: transcript.text,
      raw: transcript.text,
      polished: false,
      reason: null,
      elapsedMs: 0,
    }
    if (deps.polish) {
      const handle = runVoicePolish(transcript.text, deps.polish, {
        onStart: () => {
          if (!session.disposed && session.revision === revision) {
            emitPendingPhase(store, 'polishing')
          }
        },
      })
      session.skipPolish = handle.skip
      outcome = await handle.promise
      if (session.skipPolish === handle.skip) session.skipPolish = null
      if (session.disposed || session.revision !== revision) return
    }
    if (outcome.polished) deps.insertTranscript(outcome.text, session.caret, outcome.raw)
    else deps.insertTranscript(outcome.text, session.caret)
    deps.onPolishOutcome?.(outcome)
  } catch (err) {
    if (session.disposed || session.revision !== revision) return
    reportVoiceError(deps.toast, parseVoiceError(err))
  } finally {
    if (session.revision === revision) resetVoice(deps, store, session)
  }
}

const requestVoiceStop = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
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
  deps.clearRevert?.()
  const attempt: VoiceStartAttempt = { sessionId: null, stopRequested: false }
  session.startAttempt = attempt
  session.revision += 1
  session.caret = deps.captureCaret()
  store.emit({ ...IDLE_SNAPSHOT, phase: 'starting' })
  try {
    const { sessionId } = await deps.bridge.voiceStart()
    if (session.startAttempt !== attempt) {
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
  } catch {}
}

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
      deps.clearRevert?.()
      unsubscribe?.()
      unsubscribe = null
      const activeId = store.getSessionId()
      if (activeId) cancelHostSession(deps.bridge, activeId)
      resetVoice(deps, store, session)
    },
    toggle: () => {
      const { phase } = store.getSnapshot()
      if (phase === 'idle') return void runVoiceStart(deps, store, session)
      // Shortcut parity with Esc / the Skip button while polishing; transcribing/starting stay
      // intentionally non-toggleable (recording toggle must never silently cancel post-stop work).
      if (phase === 'polishing') return void session.skipPolish?.()
      if (phase !== 'recording') return
      requestVoiceStop(deps, store, session)
    },
    cancel: () => cancelVoiceSession(deps, store, session),
    discard: () => discardPendingVoice(deps, store, session),
    skipPolish: () => session.skipPolish?.(),
  }
}
