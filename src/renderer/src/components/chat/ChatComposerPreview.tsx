import { type ReactNode, type RefObject, useMemo } from 'react'
import { cn } from '@/ui'
import { type MarkdownInline, parseInline } from '../../report-markdown.ts'
import { ImageRefPill } from '../ReportMarkdown.tsx'
import { type ComposerPreviewLine, splitComposerLines } from './composer-markdown.ts'

const Marker = ({ children }: { children: ReactNode }) => (
  <span className="font-normal text-faint no-underline">{children}</span>
)

const ComposerInline = ({ nodes, imageCount }: { nodes: MarkdownInline[]; imageCount: number }) => (
  <>
    {nodes.map((node, index) => {
      const key = `${node.type}:${index}`
      switch (node.type) {
        case 'text':
          return node.text
        case 'image_ref':
          return (
            <ImageRefPill
              key={key}
              index={node.index}
              label={node.label}
              imageCount={imageCount}
              compact
            />
          )
        case 'code':
          return (
            <span
              key={key}
              className="-mx-[2px] rounded-[3px] bg-fill-2 px-[2px] text-ink [box-decoration-break:clone]"
            >
              <Marker>`</Marker>
              {node.text}
              <Marker>`</Marker>
            </span>
          )
        case 'strong':
          return (
            <strong key={key} className="font-semibold text-ink">
              <Marker>**</Marker>
              <ComposerInline nodes={node.children} imageCount={imageCount} />
              <Marker>**</Marker>
            </strong>
          )
        case 'emphasis':
          return (
            <em key={key}>
              <Marker>*</Marker>
              <ComposerInline nodes={node.children} imageCount={imageCount} />
              <Marker>*</Marker>
            </em>
          )
        case 'strikethrough':
          return (
            <del key={key} className="text-muted">
              <Marker>~~</Marker>
              <ComposerInline nodes={node.children} imageCount={imageCount} />
              <Marker>~~</Marker>
            </del>
          )
        case 'link':
          return (
            <span key={key}>
              <Marker>[</Marker>
              <span className="text-accent underline decoration-accent/40 underline-offset-2">
                <ComposerInline nodes={node.children} imageCount={imageCount} />
              </span>
              <Marker>]({node.url})</Marker>
            </span>
          )
        default:
          return null
      }
    })}
  </>
)

const ComposerPreviewLineRow = ({
  line,
  imageCount,
}: {
  line: ComposerPreviewLine
  imageCount: number
}) => {
  const empty = line.marker.length === 0 && line.body.length === 0
  const inline = useMemo(
    () => (!line.inCode && line.body ? parseInline(line.body) : []),
    [line.body, line.inCode]
  )
  const renderContent = () => {
    if (empty) return <br />
    if (line.inCode) return line.body
    return (
      <>
        {line.marker && (
          <span
            className={cn('font-normal', line.kind === 'heading' ? 'text-faint' : 'text-accent')}
          >
            {line.marker}
          </span>
        )}
        <ComposerInline nodes={inline} imageCount={imageCount} />
      </>
    )
  }
  return (
    <div
      className={cn(
        'whitespace-pre-wrap break-words [overflow-wrap:anywhere]',
        line.inCode && '-mx-3.5 bg-fill-1/80 px-3.5',
        line.isFence && 'text-faint',
        line.kind === 'heading' && 'font-semibold text-ink',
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
  imageCount,
  visible,
}: {
  previewRef: RefObject<HTMLDivElement | null>
  draft: string
  imageCount: number
  visible: boolean
}) => {
  const lines = useMemo(() => splitComposerLines(draft), [draft])
  return (
    <div
      ref={previewRef}
      data-testid="chat-composer-preview"
      aria-hidden="true"
      className={cn(
        'as-scroll pointer-events-none absolute inset-0 overflow-y-auto px-3.5 py-2.5 font-sans text-[13.5px] leading-relaxed text-ink',
        !visible && 'invisible'
      )}
    >
      {lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: line order mirrors textarea line offsets
        <ComposerPreviewLineRow key={index} line={line} imageCount={imageCount} />
      ))}
    </div>
  )
}
