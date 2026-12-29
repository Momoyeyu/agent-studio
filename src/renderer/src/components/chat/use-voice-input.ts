import { type RefObject, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useToast } from '@/ui'
import { api } from '../../api.ts'
import { hasOpenChatOverlay } from './composer-action.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { captureComposerCaret } from './composer-insert-text.ts'
import {
  createVoiceInputController,
  shouldCancelRecordingOnEscape,
  type VoiceInputSnapshot,
} from './voice-input-controller.ts'

export interface UseVoiceInputOptions {
  nodeId: string
  disabled: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
}

export interface VoiceInputBinding extends VoiceInputSnapshot {
  toggle: () => void
  cancel: () => void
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
      }),
    [nodeId]
  )

  useEffect(() => {
    controller.mount()
    return () => controller.dispose()
  }, [controller])

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  )

  const isArmed = snapshot.phase === 'recording' || snapshot.phase === 'starting'
  useEffect(() => {
    if (!isArmed || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      const overlayOpen = typeof document !== 'undefined' && hasOpenChatOverlay(document)
      const phase = controller.getSnapshot().phase
      if (!shouldCancelRecordingOnEscape(event, { phase, overlayOpen })) return
      // Capture phase + preventDefault keeps ChatView's bubble-phase Escape-to-interrupt quiet too.
      event.preventDefault()
      event.stopPropagation()
      controller.cancel()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [controller, isArmed])

  return { ...snapshot, toggle: controller.toggle, cancel: controller.cancel }
}
