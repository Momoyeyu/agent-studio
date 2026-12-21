import { Check, Copy, Image as ImageIcon } from 'lucide-react'
import { cn, IconButton, useCopy } from '@/ui'
import type { MarkdownBlock, MarkdownInline } from '../report-markdown.ts'

const CodeCopyButton = ({ code }: { code: string }) => {
  const { copied, copy } = useCopy()
  return (
    <IconButton
      size="xs"
      tooltip={copied ? '已复制' : '复制代码'}
      aria-label={copied ? '已复制' : '复制代码'}
      onClick={() => void copy(code, '已复制代码')}
    >
      {copied ? <Check /> : <Copy />}
    </IconButton>
  )
}

interface InlineContentProps {
  nodes: MarkdownInline[]
  onOpenLink: (url: string) => void
  imageCount?: number
}

export const ImageRefPill = ({
  index,
  label,
  imageCount,
  compact = false,
}: {
  index: number
  label: string
  imageCount?: number
  compact?: boolean
}) => {
  if (imageCount !== undefined && index > imageCount) {
    return <>{compact ? `@[图片 ${index}]` : label}</>
  }
  return (
    <span
      data-image-ref={String(index)}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border border-accent/30 bg-panel/85 py-0 align-baseline text-[0.92em] leading-snug font-medium text-accent',
        compact ? '-mx-0.5 px-1.5' : 'mx-0.5 px-2'
      )}
    >
      <ImageIcon size={12} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      {label}
    </span>
  )
}

const InlineContent = ({ nodes, onOpenLink, imageCount }: InlineContentProps) => (
  <>
    {nodes.map((node, index) => {
      const key = `${node.type}:${index}`
      switch (node.type) {
        case 'text':
          return node.text
        case 'image_ref':
          return (
            <ImageRefPill key={key} index={node.index} label={node.label} imageCount={imageCount} />
          )
        case 'code':
          return (
            <code
              key={key}
              className="rounded-[5px] border border-line/70 bg-fill-2 px-1 py-0.5 font-mono text-[0.88em] text-ink [overflow-wrap:anywhere]"
            >
              {node.text}
            </code>
          )
        case 'strong':
          return (
            <strong key={key} className="font-semibold text-ink">
              <InlineContent
                nodes={node.children}
                onOpenLink={onOpenLink}
                imageCount={imageCount}
              />
            </strong>
          )
        case 'emphasis':
          return (
            <em key={key}>
              <InlineContent
                nodes={node.children}
                onOpenLink={onOpenLink}
                imageCount={imageCount}
              />
            </em>
          )
        case 'strikethrough':
          return (
            <del key={key} className="text-muted line-through">
              <InlineContent
                nodes={node.children}
                onOpenLink={onOpenLink}
                imageCount={imageCount}
              />
            </del>
          )
        case 'link':
          return (
            <a
              key={key}
              href={node.url}
              onClick={(event) => {
                event.preventDefault()
                onOpenLink(node.url)
              }}
              className="cursor-pointer text-accent underline decoration-accent/40 underline-offset-2 transition-colors [overflow-wrap:anywhere] hover:decoration-accent"
            >
              <InlineContent
                nodes={node.children}
                onOpenLink={onOpenLink}
                imageCount={imageCount}
              />
            </a>
          )
        default:
          return null
      }
    })}
  </>
)

const HEADING_CLASSES: Record<number, string> = {
  1: 'text-[15px] font-semibold tracking-tight text-ink',
  2: 'text-[14px] font-semibold tracking-tight text-ink',
  3: 'text-[13.5px] font-semibold text-ink',
  4: 'text-[13px] font-semibold text-ink',
  5: 'text-[13px] font-semibold text-ink',
  6: 'text-[12.5px] font-semibold text-muted',
}

const MarkdownScrollRegion = ({
  label,
  className,
  children,
}: {
  label: string
  className?: string
  children: React.ReactNode
}) => (
  <section
    aria-label={label}
    // biome-ignore lint/a11y/noNoninteractiveTabindex: horizontal overflow must be reachable by keyboard.
    tabIndex={0}
    className={cn(
      'as-scroll max-w-full overflow-x-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring',
      className
    )}
  >
    {children}
  </section>
)

const MarkdownTable = ({
  block,
  onOpenLink,
}: {
  block: Extract<MarkdownBlock, { type: 'table' }>
  onOpenLink: (url: string) => void
}) => (
  <MarkdownScrollRegion label="表格" className="rounded-as-xs border border-line">
    <table className="w-full border-collapse text-left text-[12.5px] leading-snug">
      <thead className="bg-fill-2 text-ink">
        <tr>
          {block.header.map((cell, cellIndex) => (
            <th
              // biome-ignore lint/suspicious/noArrayIndexKey: static Markdown table columns
              key={cellIndex}
              style={{ textAlign: block.align[cellIndex] ?? 'left' }}
              className="border-b border-line px-2.5 py-1.5 font-semibold [overflow-wrap:anywhere]"
            >
              <InlineContent nodes={cell} onOpenLink={onOpenLink} />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {block.rows.map((row, rowIndex) => (
          <tr
            // biome-ignore lint/suspicious/noArrayIndexKey: static Markdown table rows
            key={rowIndex}
            className="border-b border-line/60 last:border-b-0"
          >
            {row.map((cell, cellIndex) => (
              <td
                // biome-ignore lint/suspicious/noArrayIndexKey: static Markdown table columns
                key={cellIndex}
                style={{ textAlign: block.align[cellIndex] ?? 'left' }}
                className="px-2.5 py-1.5 align-top text-ink [overflow-wrap:anywhere]"
              >
                <InlineContent nodes={cell} onOpenLink={onOpenLink} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  </MarkdownScrollRegion>
)

const BlockRenderer = ({
  block,
  onOpenLink,
  inListItem,
  singleBlock,
  showCodeCopy,
  imageCount,
}: {
  block: MarkdownBlock
  onOpenLink: (url: string) => void
  inListItem: boolean
  singleBlock: boolean
  showCodeCopy?: boolean
  imageCount?: number
}) => {
  switch (block.type) {
    case 'heading': {
      const Tag = `h${block.level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return (
        <Tag className={cn('break-words', HEADING_CLASSES[block.level])}>
          <InlineContent nodes={block.children} onOpenLink={onOpenLink} imageCount={imageCount} />
        </Tag>
      )
    }
    case 'paragraph':
      if (inListItem && singleBlock) {
        return (
          <InlineContent nodes={block.children} onOpenLink={onOpenLink} imageCount={imageCount} />
        )
      }
      return (
        <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
          <InlineContent nodes={block.children} onOpenLink={onOpenLink} imageCount={imageCount} />
        </p>
      )
    case 'code':
      return (
        <div className="cursor-text overflow-hidden rounded-[var(--as-radius-xs)] border border-line bg-app select-text">
          {showCodeCopy || block.language ? (
            <div className="flex items-center justify-between gap-2 border-b border-line/70 bg-fill-1 px-2.5 py-1 font-mono text-[11px] text-muted select-none">
              <span className="min-w-0 truncate" title={block.language || undefined}>
                {block.language || 'code'}
              </span>
              {showCodeCopy && <CodeCopyButton code={block.code} />}
            </div>
          ) : null}
          <MarkdownScrollRegion label="代码块">
            <pre className="cursor-text p-2.5 font-mono text-[12px] leading-relaxed text-ink select-text">
              <code>{block.code}</code>
            </pre>
          </MarkdownScrollRegion>
        </div>
      )
    case 'blockquote':
      return (
        <blockquote className="space-y-1.5 border-l-2 border-line-strong pl-3 text-muted">
          <BlockContent
            blocks={block.children}
            onOpenLink={onOpenLink}
            showCodeCopy={showCodeCopy}
            imageCount={imageCount}
          />
        </blockquote>
      )
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul'
      return (
        <Tag
          start={block.ordered ? block.start : undefined}
          className={cn(
            'space-y-1 pl-5',
            block.ordered ? 'list-decimal' : 'list-disc',
            'marker:text-muted'
          )}
        >
          {block.items.map((item, itemIndex) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: static parsed Markdown list items
              key={itemIndex}
              className="pl-0.5 break-words [&_p]:whitespace-pre-wrap"
            >
              <div className="space-y-1.5">
                <BlockContent
                  blocks={item}
                  onOpenLink={onOpenLink}
                  inListItem
                  showCodeCopy={showCodeCopy}
                  imageCount={imageCount}
                />
              </div>
            </li>
          ))}
        </Tag>
      )
    }
    case 'table':
      return <MarkdownTable block={block} onOpenLink={onOpenLink} />
    case 'hr':
      return <hr className="border-line" />
    default:
      return null
  }
}

export const BlockContent = ({
  blocks,
  onOpenLink,
  inListItem = false,
  showCodeCopy = false,
  imageCount,
}: {
  blocks: MarkdownBlock[]
  onOpenLink: (url: string) => void
  inListItem?: boolean
  showCodeCopy?: boolean
  imageCount?: number
}) => (
  <>
    {blocks.map((block, index) => {
      const key = `${block.type}:${index}`
      return (
        <BlockRenderer
          key={key}
          block={block}
          onOpenLink={onOpenLink}
          inListItem={inListItem}
          singleBlock={blocks.length === 1}
          showCodeCopy={showCodeCopy}
          imageCount={imageCount}
        />
      )
    })}
  </>
)
