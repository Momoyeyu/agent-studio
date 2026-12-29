import { Loader2, Mic, X } from 'lucide-react'
import { memo, type RefObject } from 'react'
import { cn, IconButton } from '@/ui'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { useVoiceInput } from './use-voice-input.ts'
import { formatVoiceElapsed, type VoiceInputPhase } from './voice-input-controller.ts'

const VOICE_TOOLTIP: Record<VoiceInputPhase, string> = {
  idle: '语音输入',
  starting: '语音输入',
  recording: '停止录音',
  transcribing: '正在识别…',
  polishing: '正在润色…',
}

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

/**
 * Mic toggle plus recording timer and cancel affordance. Isolated from `ChatComposer` so the ~10 Hz
 * `host://voice-state` level/elapsed updates re-render only this control, never the timeline.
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
  const { phase, elapsedMs, level, toggle, cancel } = useVoiceInput({
    nodeId,
    disabled,
    composerRef,
  })
  const isRecording = phase === 'recording'
  const isPending = phase === 'transcribing' || phase === 'polishing'
  const tooltip = VOICE_TOOLTIP[phase]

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
            onClick={cancel}
          >
            <X />
          </IconButton>
        </>
      ) : null}
      {isPending && (
        <span role="status" className="hidden text-[12px] text-muted @[345px]/composer:inline">
          {phase === 'polishing' ? '润色中 · Esc 跳过' : '正在识别…'}
        </span>
      )}
      <IconButton
        size="sm"
        data-testid="composer-voice-action"
        data-voice-state={phase}
        tooltip={tooltip}
        aria-label={tooltip}
        disabled={disabled || phase === 'starting' || isPending}
        onClick={toggle}
        className={cn(
          isRecording &&
            'bg-danger-soft text-danger hover:bg-danger-soft hover:text-danger active:bg-danger-soft'
        )}
      >
        {isPending ? <Loader2 className="motion-safe:animate-spin" /> : <Mic />}
      </IconButton>
    </div>
  )
})
