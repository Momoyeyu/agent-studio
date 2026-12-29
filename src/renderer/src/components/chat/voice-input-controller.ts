import type {
  VoiceError,
  VoiceErrorCode,
  VoiceStateEvent,
  VoiceStatus,
} from '../../../../shared/voice.ts'
import type { AgentStudioBridge } from '../../bridge/host-bridge.ts'
import { parseVoiceError } from '../../bridge/tauri-host.ts'
import { type ImeKeyEventLike, isImeComposingKey } from '../ime-guard.ts'
import { runVoicePolish, type VoicePolishRunnerDeps } from './voice-polish-runner.ts'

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

export interface VoiceToastSink {
  info: (message: string) => unknown
  error: (message: string) => unknown
}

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
}

export interface VoiceEscapeEvent extends ImeKeyEventLike {
  defaultPrevented?: boolean
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}

const IDLE_SNAPSHOT: VoiceInputSnapshot = { phase: 'idle', elapsedMs: 0, level: 0, partialText: '' }

const GENERIC_ENGINE_FAILURE = '语音识别失败，请重试'

const VOICE_ERROR_COPY: Record<Exclude<VoiceErrorCode, 'busy' | 'engine-failed'>, string> = {
  'permission-denied': '麦克风权限未开启，请在系统设置中允许访问麦克风',
  'no-input-device': '未检测到可用的麦克风',
  'model-missing': '语音模型缺失，请重新安装或更新应用',
}

// Placeholder strings produced by `parseVoiceError` when the host sent no user-facing text.
const INTERNAL_ERROR_MESSAGES = new Set(['engine-failed', 'Voice input failed'])

export const EMPTY_TRANSCRIPT_TOAST = '没有识别到语音内容'

/** Concise Chinese toast copy for a frozen `VoiceError`; `engine-failed` prefers a host message. */
export const voiceErrorToast = (
  error: VoiceError
): { variant: 'info' | 'error'; message: string } => {
  if (error.code === 'busy') return { variant: 'info', message: '正在录音中' }
  if (error.code === 'engine-failed') {
    const hostMessage = error.message.trim()
    const useFallback = !hostMessage || INTERNAL_ERROR_MESSAGES.has(hostMessage)
    return { variant: 'error', message: useFallback ? GENERIC_ENGINE_FAILURE : hostMessage }
  }
  return { variant: 'error', message: VOICE_ERROR_COPY[error.code] }
}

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

interface VoiceSessionState<TRange> {
  caret: TRange | null
  starting: boolean
  cancelOnStart: boolean
  stopping: boolean
  disposed: boolean
  generation: number
  skipPolish: (() => void) | null
}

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
  clearPartial(deps)
  session.caret = null
  store.emit(IDLE_SNAPSHOT)
}

// Keeps the provisional span visible during the final decode and optional polish (up to seconds on
// long dictation) so the composer never blanks, and finalize replaces the span at its DOM position.
const emitPendingPhase = (store: VoiceStore, phase: 'transcribing' | 'polishing') => {
  store.emit({ ...store.getSnapshot(), phase, level: 0, partialText: '' })
}

const reportVoiceError = (toast: VoiceToastSink, error: VoiceError) => {
  const { variant, message } = voiceErrorToast(error)
  if (variant === 'info') toast.info(message)
  else toast.error(message)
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
  if (session.disposed || session.cancelOnStart) return
  const activeId = store.getSessionId()
  if (activeId && event.sessionId && event.sessionId !== activeId) return
  if (event.error) {
    clearPartial(deps)
    reportVoiceError(deps.toast, event.error)
  }
  if (session.stopping) return
  if (event.status === 'recording') {
    store.setSessionId(event.sessionId ?? activeId)
    syncPartial(deps, store, session, event.partialText)
    store.emit({
      phase: 'recording',
      elapsedMs: event.elapsedMs,
      level: event.level,
      partialText: event.partialText,
    })
    return
  }
  if (event.status === 'transcribing') {
    emitPendingPhase(store, 'transcribing')
    return
  }
  if (session.starting) return
  store.setSessionId(null)
  resetVoice(deps, store, session)
}

const runVoiceStart = async <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  const busy = session.starting || session.stopping || store.getSessionId()
  if (session.disposed || busy || store.getSnapshot().phase !== 'idle' || deps.isDisabled()) return
  session.starting = true
  session.cancelOnStart = false
  session.caret = deps.captureCaret()
  store.emit({ phase: 'starting', elapsedMs: 0, level: 0, partialText: '' })
  try {
    const { sessionId } = await deps.bridge.voiceStart()
    session.starting = false
    if (session.disposed || session.cancelOnStart) {
      session.cancelOnStart = false
      cancelHostSession(deps.bridge, sessionId)
      return
    }
    const priorId = store.getSessionId()
    store.setSessionId(sessionId)
    if (priorId && priorId !== sessionId) {
      clearPartial(deps)
      store.emit({ phase: 'recording', elapsedMs: 0, level: 0, partialText: '' })
      return
    }
    store.emit({ ...store.getSnapshot(), phase: 'recording', elapsedMs: 0, level: 0 })
  } catch (err) {
    session.starting = false
    session.cancelOnStart = false
    if (session.disposed) return
    resetVoice(deps, store, session)
    reportVoiceError(deps.toast, parseVoiceError(err))
  }
}

const runVoiceStop = async <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  const activeId = store.getSessionId()
  const { generation } = session
  if (session.disposed || session.stopping || !activeId) return
  if (store.getSnapshot().phase !== 'recording') return
  session.stopping = true
  emitPendingPhase(store, 'transcribing')
  try {
    const transcript = await deps.bridge.voiceStop(activeId)
    if (session.disposed || session.generation !== generation) return
    if (!transcript.text.trim()) {
      deps.toast.info(EMPTY_TRANSCRIPT_TOAST)
      return
    }
    let text = transcript.text
    if (deps.polish) {
      emitPendingPhase(store, 'polishing')
      const handle = runVoicePolish(text, deps.polish)
      session.skipPolish = handle.skip
      text = await handle.promise
      if (session.skipPolish === handle.skip) session.skipPolish = null
      if (session.disposed || session.generation !== generation) return
    }
    deps.insertTranscript(text, session.caret)
  } catch (err) {
    if (session.disposed || session.generation !== generation) return
    reportVoiceError(deps.toast, parseVoiceError(err))
  } finally {
    if (session.generation === generation) {
      session.stopping = false
      store.setSessionId(null)
      if (!session.disposed) resetVoice(deps, store, session)
    }
  }
}

const cancelVoiceSession = <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  if (session.disposed) return
  if (session.starting) {
    session.cancelOnStart = true
    resetVoice(deps, store, session)
    return
  }
  const activeId = store.getSessionId()
  if (!activeId || session.stopping) return
  store.setSessionId(null)
  cancelHostSession(deps.bridge, activeId)
  resetVoice(deps, store, session)
}

const hydrateVoiceState = async <TRange>(
  deps: VoiceInputDeps<TRange>,
  store: VoiceStore,
  session: VoiceSessionState<TRange>
) => {
  try {
    const state = await deps.bridge.voiceGetState()
    const busy = session.starting || session.stopping || store.getSessionId()
    if (session.disposed || busy || state.status === 'idle') return
    const partialText = state.status === 'recording' ? state.partialText : ''
    store.setSessionId(state.sessionId)
    if (partialText) deps.setPartialText(partialText, session.caret)
    store.emit({
      phase: state.status,
      elapsedMs: state.elapsedMs,
      level: state.level,
      partialText,
    })
    if (state.error) reportVoiceError(deps.toast, state.error)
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
  const session: VoiceSessionState<TRange> = {
    caret: null,
    starting: false,
    cancelOnStart: false,
    stopping: false,
    disposed: false,
    generation: 0,
    skipPolish: null,
  }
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
      session.generation += 1
      session.stopping = false
      session.skipPolish?.()
      session.skipPolish = null
      unsubscribe?.()
      unsubscribe = null
      if (session.starting) session.cancelOnStart = true
      const activeId = store.getSessionId()
      store.setSessionId(null)
      if (activeId) cancelHostSession(deps.bridge, activeId)
      resetVoice(deps, store, session)
    },
    toggle: () => {
      const { phase } = store.getSnapshot()
      if (phase === 'recording') void runVoiceStop(deps, store, session)
      else if (phase === 'idle') void runVoiceStart(deps, store, session)
    },
    cancel: () => cancelVoiceSession(deps, store, session),
    skipPolish: () => session.skipPolish?.(),
  }
}
