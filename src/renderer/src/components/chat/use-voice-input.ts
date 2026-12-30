import { type RefObject, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useToast } from '@/ui'
import { api } from '../../api.ts'
import { ensureLlmSettingsLoaded, getLlmSettingsSnapshot } from '../../llm-settings-store.ts'
import { clearVoicePolishRevert, retainVoicePolishRevert } from '../../voice-polish-revert.ts'
import { hasOpenChatOverlay } from './composer-action.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { captureComposerCaret } from './composer-insert-text.ts'
import {
  createVoiceInputController,
  shouldCancelRecordingOnEscape,
  shouldSkipPolishOnEscape,
  type VoiceInputPhase,
  type VoiceInputSnapshot,
} from './voice-input-controller.ts'

interface VoiceSessionRegistration {
  getPhase: () => VoiceInputPhase
  toggle: () => void
  discard: () => void
}

const voiceSessions = new Map<string, VoiceSessionRegistration>()

/**
 * Publishes the live voice session bound to `nodeId`'s composer. Sibling composer hooks (Enter and
 * Send gates, provisional-span deletion) and workspace shortcuts read it imperatively at event
 * time, so no prop drilling and no 10 Hz level/elapsed re-render is needed.
 */
export const registerVoiceSession = (
  nodeId: string,
  registration: VoiceSessionRegistration
): (() => void) => {
  voiceSessions.set(nodeId, registration)
  return () => {
    if (voiceSessions.get(nodeId) === registration) voiceSessions.delete(nodeId)
  }
}

/** True while `nodeId` has a non-idle dictation (`starting`/`recording`/`transcribing`/`polishing`). */
export const isVoiceSessionActive = (nodeId: string): boolean => {
  const registration = voiceSessions.get(nodeId)
  return registration ? registration.getPhase() !== 'idle' : false
}

/** Drops `nodeId`'s in-flight dictation without inserting (the user deleted its provisional span). */
export const discardVoiceSession = (nodeId: string): void => {
  voiceSessions.get(nodeId)?.discard()
}

/** Toggles dictation for `nodeId`; returns false when no composer voice session is mounted. */
export const toggleVoiceSession = (nodeId: string): boolean => {
  const registration = voiceSessions.get(nodeId)
  if (!registration) return false
  registration.toggle()
  return true
}

export interface UseVoiceInputOptions {
  nodeId: string
  disabled: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
}

export interface VoiceInputBinding extends VoiceInputSnapshot {
  toggle: () => void
  cancel: () => void
  skipPolish: () => void
}

/**
 * Binds one voice session to one composer. Keyed by `nodeId` so switching nodes or unmounting
 * disposes the controller, which cancels any open microphone session instead of leaving it live.
 */
export const useVoiceInput = ({
  nodeId,
  disabled,
  composerRef,
}: UseVoiceInputOptions): VoiceInputBinding => {
  const toast = useToast()
  const latest = useRef({ disabled, composerRef, toast })
  latest.current = { disabled, composerRef, toast }

  // biome-ignore lint/correctness/useExhaustiveDependencies: `nodeId` is the intentional session key
  const controller = useMemo(
    () =>
      createVoiceInputController<Range>({
        bridge: api,
        isDisabled: () => latest.current.disabled,
        captureCaret: () =>
          captureComposerCaret(latest.current.composerRef?.current?.getElement() ?? null),
        insertTranscript: (text, caret) =>
          latest.current.composerRef?.current?.commitVoicePartial(text, caret),
        setPartialText: (text, caret) =>
          latest.current.composerRef?.current?.setVoicePartial(text, caret),
        toast: {
          info: (message) => latest.current.toast.info(message),
          error: (message) => latest.current.toast.error(message),
        },
        polish: {
          isPolishActive: async () => {
            await ensureLlmSettingsLoaded()
            return getLlmSettingsSnapshot().voice.polish_active
          },
          polish: (input, signal) => api.polishVoiceTranscript(input, signal),
          cancelPolish: (requestId) => api.cancelVoicePolish(requestId),
        },
        revert: {
          retain: (raw, polished) => retainVoicePolishRevert(nodeId, raw, polished),
          clear: () => clearVoicePolishRevert(nodeId),
        },
      }),
    [nodeId]
  )

  useEffect(() => {
    const unregister = registerVoiceSession(nodeId, {
      getPhase: () => controller.getSnapshot().phase,
      toggle: controller.toggle,
      discard: controller.discard,
    })
    controller.mount()
    return () => {
      unregister()
      controller.dispose()
    }
  }, [controller, nodeId])

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  )

  const isArmed =
    snapshot.phase === 'recording' ||
    snapshot.phase === 'starting' ||
    snapshot.phase === 'polishing'
  useEffect(() => {
    if (!isArmed || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      const overlayOpen = typeof document !== 'undefined' && hasOpenChatOverlay(document)
      const phase = controller.getSnapshot().phase
      // Capture phase + preventDefault keeps ChatView's bubble-phase Escape-to-interrupt quiet too.
      if (shouldSkipPolishOnEscape(event, { phase, overlayOpen })) {
        event.preventDefault()
        event.stopPropagation()
        controller.skipPolish()
        return
      }
      if (!shouldCancelRecordingOnEscape(event, { phase, overlayOpen })) return
      event.preventDefault()
      event.stopPropagation()
      controller.cancel()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [controller, isArmed])

  return {
    ...snapshot,
    toggle: controller.toggle,
    cancel: controller.cancel,
    skipPolish: controller.skipPolish,
  }
}
