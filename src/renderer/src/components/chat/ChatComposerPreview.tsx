import { type RefObject, useMemo } from 'react'
import { cn } from '@/ui'
import {
  type ComposerInlineTone,
  type ComposerPreviewLine,
  splitComposerLines,
  tokenizeComposerInline,
} from './composer-markdown.ts'

// Color/background/decoration only: changing font-weight, font-style, font-size, padding, margins,
// borders or inline-flex pills here would shift glyph positions relative to the native textarea.
const TONE_CLASSES: Record<Exclude<ComposerInlineTone, 'plain'>, string> = {
  marker: 'text-faint',
  image: 'rounded-[3px] bg-accent/10 text-accent',
  code: 'rounded-[3px] bg-fill-2 text-ink [box-decoration-break:clone]',
  strong: 'text-ink',
  emphasis: 'text-ink',
  strikethrough: 'text-muted line-through',
  link: 'text-accent underline decoration-accent/40 underline-offset-2',
}

const ComposerPreviewLineRow = ({ line }: { line: ComposerPreviewLine }) => {
  const empty = line.marker.length === 0 && line.body.length === 0
  const segments = useMemo(
    () => (!line.inCode && line.body ? tokenizeComposerInline(line.body) : []),
    [line.body, line.inCode]
  )
  const renderContent = () => {
    if (empty) return <br />
    if (line.inCode) return line.body
    return (
      <>
        {line.marker && (
          <span className={line.kind === 'heading' ? 'text-faint' : 'text-accent'}>
            {line.marker}
          </span>
        )}
        {segments.map((segment, index) =>
          segment.tone === 'plain' ? (
            segment.text
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: segment order mirrors source offsets
            <span key={index} className={TONE_CLASSES[segment.tone]}>
              {segment.text}
            </span>
          )
        )}
      </>
    )
  }
  return (
    <div
      className={cn(
        line.inCode && '-mx-4 bg-fill-1/80 px-4',
        line.isFence && 'text-faint',
        line.kind === 'heading' && 'text-ink',
        line.kind === 'blockquote' && 'text-muted'
      )}
    >
      {renderContent()}
    </div>
  )
}

export const ChatComposerPreview = ({
  previewRef,
  draft,
  visible,
}: {
  previewRef: RefObject<HTMLDivElement | null>
  draft: string
  visible: boolean
}) => {
  const lines = useMemo(() => splitComposerLines(draft), [draft])
  return (
    <div
      ref={previewRef}
      data-testid="chat-composer-preview"
      aria-hidden="true"
      className={cn(
        'as-scroll pointer-events-none absolute inset-0 overflow-y-auto whitespace-pre-wrap break-words px-4 py-2.5 font-sans text-[13.5px] leading-relaxed font-normal text-ink',
        !visible && 'invisible'
      )}
    >
      {lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: line order mirrors textarea line offsets
        <ComposerPreviewLineRow key={index} line={line} />
      ))}
    </div>
  )
}
