import { Loader2, Mic, SkipForward, Sparkles, Undo2, X } from 'lucide-react'
import { memo, type RefObject, useSyncExternalStore } from 'react'
import { cn, IconButton } from '@/ui'
import { api } from '../../api.ts'
import { getNodeChatState, subscribeChatStore } from '../../chat-store-state.ts'
import {
  clearVoicePolishRevert,
  getVoicePolishRevert,
  subscribeVoicePolishRevert,
} from '../../voice-polish-revert.ts'
import { voiceInputShortcutLabel } from '../workspace-shortcuts.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { useVoiceInput } from './use-voice-input.ts'
import { formatVoiceElapsed, type VoiceInputPhase } from './voice-input-controller.ts'

const voiceTooltip = (phase: VoiceInputPhase, shortcut: string): string => {
  if (phase === 'recording') return `停止录音（${shortcut}）`
  if (phase === 'transcribing') return '正在识别…'
  if (phase === 'polishing') return '正在润色…'
  return `语音输入（${shortcut}）`
}

// Clicking a toolbar button would otherwise blur the contentEditable and lose the caret before the
// action runs; keyboard focus and activation stay untouched.
const keepComposerFocus = (event: { preventDefault: () => void }) => event.preventDefault()

const RecordingPill = ({ elapsedMs, level }: { elapsedMs: number; level: number }) => {
  const clamped = Math.min(1, Math.max(0, level))
  return (
    <span
      data-testid="composer-voice-timer"
      role="status"
      aria-label="正在录音"
      className="flex h-6 items-center gap-1.5 rounded-full @max-[265px]/composer:mr-auto bg-danger-soft px-1.5 text-[12px] @[280px]/composer:px-2 font-medium tabular-nums text-danger"
    >
      <span
        aria-hidden="true"
        className="h-1.5 w-1.5 rounded-full bg-danger motion-safe:transition-opacity"
        style={{ opacity: 0.4 + clamped * 0.6 }}
      />
      {formatVoiceElapsed(elapsedMs)}
    </span>
  )
}

const VoiceActionIcon = ({ phase }: { phase: VoiceInputPhase }) => {
  if (phase === 'polishing') return <Sparkles className="motion-safe:animate-pulse" />
  if (phase === 'transcribing') return <Loader2 className="motion-safe:animate-spin" />
  return <Mic />
}

/**
 * Mic toggle plus recording timer, cancel, and polish-skip affordances. Isolated from `ChatComposer`
 * so the ~10 Hz `host://voice-state` level/elapsed updates re-render only this control, never the
 * timeline.
 */
export const ComposerVoiceAction = memo(function ComposerVoiceAction({
  nodeId,
  disabled,
  composerRef,
}: {
  nodeId: string
  disabled: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
}) {
  const { phase, elapsedMs, level, toggle, cancel, skipPolish } = useVoiceInput({
    nodeId,
    disabled,
    composerRef,
  })
  const retained = useSyncExternalStore(
    subscribeVoicePolishRevert,
    () => getVoicePolishRevert(nodeId),
    () => null
  )
  // Boolean selector: streaming timeline deltas and ordinary typing never re-render this control.
  const hasPolishedInDraft = useSyncExternalStore(
    subscribeChatStore,
    () =>
      Boolean(retained) &&
      getNodeChatState(nodeId).composer.draft.text.includes(retained?.polished ?? ''),
    () => false
  )
  const isRecording = phase === 'recording'
  const isPolishing = phase === 'polishing'
  const isPending = phase === 'transcribing' || isPolishing
  const canRevert = phase === 'idle' && hasPolishedInDraft
  const tooltip = voiceTooltip(phase, voiceInputShortcutLabel(api.platform))

  const handleRevert = () => {
    if (!retained) return
    composerRef.current?.revertVoicePolish(retained.polished, retained.raw)
    clearVoicePolishRevert(nodeId)
  }

  return (
    <div
      className={cn(
        'flex min-w-0 items-center justify-end gap-1 @[280px]/composer:gap-1.5',
        isRecording && '@max-[265px]/composer:col-span-full @max-[265px]/composer:row-start-1'
      )}
    >
      {isRecording ? (
        <>
          <RecordingPill elapsedMs={elapsedMs} level={level} />
          <IconButton
            size="xs"
            data-testid="composer-voice-cancel"
            tooltip="取消录音"
            aria-label="取消录音"
            onMouseDown={keepComposerFocus}
            onClick={cancel}
          >
            <X />
          </IconButton>
        </>
      ) : null}
      {isPending && (
        <span role="status" className="hidden text-[12px] text-muted @[345px]/composer:inline">
          {tooltip}
        </span>
      )}
      {isPolishing ? (
        <IconButton
          size="xs"
          data-testid="composer-voice-skip-polish"
          tooltip="跳过润色"
          aria-label="跳过润色"
          onMouseDown={keepComposerFocus}
          onClick={skipPolish}
        >
          <SkipForward />
        </IconButton>
      ) : null}
      {canRevert && retained ? (
        <IconButton
          size="xs"
          data-testid="composer-voice-revert"
          tooltip="恢复原文"
          aria-label="恢复原文"
          disabled={disabled}
          onMouseDown={keepComposerFocus}
          onClick={handleRevert}
        >
          <Undo2 />
        </IconButton>
      ) : null}
      <IconButton
        size="sm"
        data-testid="composer-voice-action"
        data-voice-state={phase}
        tooltip={tooltip}
        aria-label={tooltip}
        disabled={disabled || phase === 'starting' || isPending}
        onMouseDown={keepComposerFocus}
        onClick={toggle}
        className={cn(
          isRecording &&
            'bg-danger-soft text-danger hover:bg-danger-soft hover:text-danger active:bg-danger-soft'
        )}
      >
        <VoiceActionIcon phase={phase} />
      </IconButton>
    </div>
  )
})
