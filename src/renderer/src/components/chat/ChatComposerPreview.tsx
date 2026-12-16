import { type RefObject, useMemo } from 'react'
import { cn } from '@/ui'
import {
  annotateComposingSegments,
  type ComposerInlineSegment,
  type ComposerInlineTone,
  type ComposerPreviewLine,
  type ComposerTextRange,
  splitComposerLines,
  tokenizeComposerInline,
} from './composer-markdown.ts'

// Color/background/decoration only: changing font-weight, font-style, font-size, padding, margins,
// borders or inline-flex pills here would shift glyph positions relative to the native textarea.
const TONE_CLASSES: Record<Exclude<ComposerInlineTone, 'plain'>, string> = {
  marker: 'text-faint',
  accent: 'text-accent',
  image: 'rounded-[3px] bg-accent/10 text-accent',
  code: 'rounded-[3px] bg-fill-2 text-ink [box-decoration-break:clone]',
  strong: 'text-ink',
  emphasis: 'text-ink',
  strikethrough: 'text-muted line-through',
  link: 'text-accent underline decoration-accent/40 underline-offset-2',
}

// Chromium paints an opaque native marked-text highlight behind transparent textarea glyphs, so
// the preview sits above the textarea (z-10) and masks that block with an opaque bg-selected fill.
// The paired -ml-[1px] pl-[1px] bleeds 1px left over the native highlight edge without moving
// glyphs or covering the caret at the end of the preedit range.
const COMPOSING_SEGMENT_CLASS =
  '-ml-[1px] rounded-[2px] bg-selected pl-[1px] text-ink underline decoration-ink/60 decoration-[1.5px] underline-offset-[3px] [box-decoration-break:clone]'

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
          segment.composing && COMPOSING_SEGMENT_CLASS
        )
        if (!className) return segment.text
        return (
          <span
            key={offset}
            data-composing={segment.composing ? 'true' : undefined}
            className={className}
          >
            {segment.text}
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
        'as-scroll pointer-events-none absolute inset-0 z-10 overflow-y-auto whitespace-pre-wrap break-words px-4 py-2.5 font-sans text-[13.5px] leading-relaxed font-normal text-ink',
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
