import { useEffect } from 'react'
import { resetVoicePolishNoticesForTest } from '../../../src/renderer/src/components/chat/voice-polish-fallback.ts'
import { getSettingsSection } from '../../../src/renderer/src/components/settings/settings-sections.ts'
import { useSettingsView } from '../../../src/renderer/src/hooks/useSettingsView.ts'
import { refreshLlmSettings } from '../../../src/renderer/src/llm-settings-store.ts'
import type { VoiceStateEvent, VoiceTranscript } from '../../../src/shared/voice.ts'
import type {
  VoicePolishFallbackReason,
  VoicePolishResult,
  VoiceSettingsView,
} from '../../../src/shared/voice-polish.ts'

// Harness-only voice/polish stubs (no microphone, audio playback, or host calls) backing the REAL
// voice controller, polish runner, fallback store, shortcut hook, and Settings section nav.
export interface PolishScriptOutcome {
  polished: boolean
  reason?: VoicePolishFallbackReason | null
  text?: string
  elapsed_ms?: number
}

type QueuedItem =
  | { kind: 'outcome'; outcome: PolishScriptOutcome }
  | { kind: 'hang' }
  | { kind: 'reject' }

let sessionSeq = 0
let activeSessionId: string | null = null
let transcriptText = '今天开会确认发布计划'
let polishActive = false
const listeners = new Set<(event: VoiceStateEvent) => void>()
const queue: QueuedItem[] = []
const hangs: Array<{ requestId: string; resolve: (r: VoicePolishResult) => void }> = []
const cancelCalls: string[] = []
const cancelled = new Set<string>()
const phaseHistory: string[] = []
let activationGate: Promise<void> | null = null
let releaseActivationGate: (() => void) | null = null
let stopGate: Promise<void> | null = null
let releaseStopGate: (() => void) | null = null

const idleEvent = (sessionId: string | null): VoiceStateEvent => ({
  sessionId,
  status: 'idle',
  elapsedMs: 0,
  level: 0,
  partialText: '',
  error: null,
})

const emit = (event: VoiceStateEvent) => {
  for (const listener of [...listeners]) listener(event)
}

const recordPhase = (phase: string) => {
  if (phaseHistory.at(-1) !== phase) phaseHistory.push(phase)
}

export const observeVoicePhases = () => {
  const sync = () => {
    const phase = document
      .querySelector('[data-testid="composer-voice-action"]')
      ?.getAttribute('data-voice-state')
    if (phase) recordPhase(phase)
  }
  sync()
  const observer = new MutationObserver(sync)
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-voice-state'],
    subtree: true,
  })
  return () => observer.disconnect()
}

const toResult = (
  requestId: string,
  raw: string,
  outcome: PolishScriptOutcome
): VoicePolishResult => ({
  request_id: requestId,
  text: outcome.text ?? (outcome.polished ? `${raw}。` : raw),
  polished: outcome.polished,
  reason: outcome.polished ? null : (outcome.reason ?? 'timeout'),
  elapsed_ms: outcome.elapsed_ms ?? 120,
})

export const voiceSettingsStubHandlers: Record<string, unknown> = {
  voiceGetState: async () =>
    activeSessionId
      ? { ...idleEvent(activeSessionId), status: 'recording' as const }
      : idleEvent(null),
  voiceStart: async () => {
    sessionSeq += 1
    const sessionId = `vs-e2e-${sessionSeq}`
    activeSessionId = sessionId
    queueMicrotask(() => {
      emit({ ...idleEvent(sessionId), status: 'recording', elapsedMs: 100, level: 0.2 })
    })
    return { sessionId }
  },
  voiceStop: async (sessionId: string): Promise<VoiceTranscript> => {
    if (stopGate) await stopGate
    if (activeSessionId === sessionId) activeSessionId = null
    return { sessionId, text: transcriptText, durationMs: 400, elapsedMs: 20 }
  },
  voiceCancel: async (sessionId: string) => {
    if (activeSessionId === sessionId) activeSessionId = null
    emit(idleEvent(sessionId))
    return { cancelled: true }
  },
  onVoiceState: (cb: (event: VoiceStateEvent) => void) => {
    listeners.add(cb)
    return () => listeners.delete(cb)
  },
  getVoiceSettings: async (): Promise<VoiceSettingsView> => {
    await activationGate
    return {
      polish_enabled: polishActive,
      polish_active: polishActive,
      llm_configured: polishActive,
    }
  },
  polishVoiceTranscript: (input: { request_id: string; text: string }) => {
    const item = queue.shift() ?? { kind: 'outcome' as const, outcome: { polished: true } }
    if (item.kind === 'reject') return Promise.reject(new Error('stub polish rpc failure'))
    if (item.kind === 'outcome')
      return Promise.resolve(toResult(input.request_id, input.text, item.outcome))
    return new Promise<VoicePolishResult>((resolve) => {
      hangs.push({ requestId: input.request_id, resolve })
    })
  },
  getVoiceState: async () => idleEvent(null),
  getLlmConfig: async () => ({
    base_url: '',
    model: '',
    has_api_key: false,
    api_key_hint: null,
    endpoint_kind: 'unset' as const,
    configured: false,
  }),
  cancelVoicePolish: async (requestId: string) => {
    cancelCalls.push(requestId)
    cancelled.add(requestId)
    return { cancelled: true }
  },
}

export const getVoiceSettingsStubHandler = (prop: PropertyKey): unknown =>
  typeof prop === 'string' && prop in voiceSettingsStubHandlers
    ? voiceSettingsStubHandlers[prop]
    : undefined

export const polishControls = {
  setActive: async (active: boolean) => {
    polishActive = active
    await refreshLlmSettings()
  },
  holdActivation: () => {
    activationGate = new Promise((resolve) => {
      releaseActivationGate = resolve
    })
  },
  releaseActivation: async (active: boolean) => {
    polishActive = active
    releaseActivationGate?.()
    releaseActivationGate = null
    activationGate = null
    await refreshLlmSettings()
  },
  setTranscript: (text: string) => {
    transcriptText = text
  },
  holdStop: () => {
    stopGate = new Promise((resolve) => {
      releaseStopGate = resolve
    })
  },
  releaseStop: () => {
    releaseStopGate?.()
    releaseStopGate = null
    stopGate = null
  },
  queueResult: (outcome: PolishScriptOutcome) => {
    queue.push({ kind: 'outcome', outcome })
  },
  queueHang: () => {
    queue.push({ kind: 'hang' })
  },
  queueReject: () => {
    queue.push({ kind: 'reject' })
  },
  resolveHang: (outcome: PolishScriptOutcome) => {
    const index = hangs.findIndex((h) => !cancelled.has(h.requestId))
    if (index < 0) return
    const [hang] = hangs.splice(index, 1)
    hang?.resolve(toResult(hang.requestId, transcriptText, outcome))
  },
  cancelCalls: () => [...cancelCalls],
  clearCancelCalls: () => {
    cancelCalls.length = 0
  },
  resetNotices: () => resetVoicePolishNoticesForTest(),
}

export const voicePhaseControls = {
  observe: observeVoicePhases,
  phaseHistory: () => [...phaseHistory],
  clearPhaseHistory: () => {
    phaseHistory.length = 0
  },
}

export const VoicePhaseTracker = () => {
  useEffect(() => observeVoicePhases(), [])
  return null
}

// Renders the REAL Settings view controller's navigation state (section/pending dirty-exit prompt).
export const HarnessSettingsPanel = () => {
  const settings = useSettingsView()
  const sectionLabel = getSettingsSection(settings.settingsSection).label
  return (
    <div
      data-testid="settings-panel"
      data-open={String(settings.settingsOpen)}
      data-section={settings.settingsSection}
      data-label={sectionLabel}
      data-pending-exit={String(settings.hasPendingSettingsExit)}
      className="flex items-center gap-2"
    >
      <span>
        settings:{settings.settingsOpen ? settings.settingsSection : 'closed'}({sectionLabel})
      </span>
      <button
        type="button"
        data-testid="settings-open-general"
        onClick={() => settings.openSettings('general')}
      >
        open-general
      </button>
      <button
        type="button"
        data-testid="settings-mark-dirty"
        onClick={() => settings.setSettingsFormDirty(true)}
      >
        mark-dirty
      </button>
      {settings.hasPendingSettingsExit ? (
        <>
          <button
            type="button"
            data-testid="settings-confirm-exit"
            onClick={settings.confirmSettingsExit}
          >
            confirm-exit
          </button>
          <button
            type="button"
            data-testid="settings-cancel-exit"
            onClick={settings.cancelSettingsExit}
          >
            cancel-exit
          </button>
        </>
      ) : null}
    </div>
  )
}
