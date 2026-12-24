import { type RefObject, useMemo } from 'react'
import { cn } from '@/ui'
import { ReferenceIcon } from '../ReferenceChip.tsx'
import {
  annotateComposingSegments,
  type ComposerInlineSegment,
  type ComposerInlineTone,
  type ComposerPreviewLine,
  type ComposerTextRange,
  splitComposerLines,
  tokenizeComposerInline,
} from './composer-markdown.ts'
import {
  COMPOSER_REF_ICON_SIZE,
  COMPOSER_TEXT_METRICS_CLASS,
  COMPOSER_COMPOSING_SEGMENT_CLASS as COMPOSING_SEGMENT_CLASS,
  COMPOSER_PREVIEW_TONE_CLASSES as TONE_CLASSES,
} from './composer-preview.ts'

const ComposerPreviewLineRow = ({
  line,
  lineOffset,
  compositionRange,
}: {
  line: ComposerPreviewLine
  lineOffset: number
  compositionRange: ComposerTextRange | null
}) => {
  const empty = line.marker.length === 0 && line.body.length === 0
  const inlineSegments = useMemo(
    () => (!line.inCode && line.body ? tokenizeComposerInline(line.body) : []),
    [line.body, line.inCode]
  )
  if (empty) {
    return (
      <div>
        <br />
      </div>
    )
  }
  const markerTone: ComposerInlineTone = line.kind === 'heading' ? 'marker' : 'accent'
  const rawSegments: ComposerInlineSegment[] = line.inCode
    ? [{ text: line.body, tone: 'plain' }]
    : [...(line.marker ? [{ text: line.marker, tone: markerTone }] : []), ...inlineSegments]
  const segments = annotateComposingSegments(rawSegments, lineOffset, compositionRange)
  let segmentOffset = 0
  return (
    <div
      className={cn(
        line.inCode && '-mx-4 bg-fill-1/80 px-4',
        line.isFence && 'text-faint',
        line.kind === 'heading' && 'text-ink',
        line.kind === 'blockquote' && 'text-muted'
      )}
    >
      {segments.map((segment) => {
        const offset = segmentOffset
        segmentOffset += segment.text.length
        const className = cn(
          segment.tone !== 'plain' && TONE_CLASSES[segment.tone],
          segment.tone === 'ref-label' && !segment.ref?.suffix && 'rounded-r-[3px]',
          segment.composing && COMPOSING_SEGMENT_CLASS
        )
        if (!className) return segment.text
        return (
          <span
            key={offset}
            data-composing={segment.composing ? 'true' : undefined}
            data-ref-kind={segment.refKind}
            className={className}
          >
            {segment.text}
            {segment.refKind && (
              <ReferenceIcon
                kind={segment.refKind}
                size={COMPOSER_REF_ICON_SIZE}
                className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-accent"
              />
            )}
          </span>
        )
      })}
    </div>
  )
}

export const ChatComposerPreview = ({
  previewRef,
  draft,
  visible,
  compositionRange = null,
}: {
  previewRef: RefObject<HTMLDivElement | null>
  draft: string
  visible: boolean
  compositionRange?: ComposerTextRange | null
}) => {
  const lines = useMemo(() => splitComposerLines(draft), [draft])
  let lineOffset = 0
  return (
    <div
      ref={previewRef}
      data-testid="chat-composer-preview"
      aria-hidden="true"
      className={cn(
        'as-scroll pointer-events-none absolute inset-0 z-10 overflow-y-auto text-ink',
        COMPOSER_TEXT_METRICS_CLASS,
        !visible && 'invisible'
      )}
    >
      {lines.map((line) => {
        const offset = lineOffset
        lineOffset += line.marker.length + line.body.length + 1
        return (
          <ComposerPreviewLineRow
            key={offset}
            line={line}
            lineOffset={offset}
            compositionRange={compositionRange}
          />
        )
      })}
    </div>
  )
}
