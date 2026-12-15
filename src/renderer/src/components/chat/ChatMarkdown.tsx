import { Check, Copy } from 'lucide-react'
import { useMemo } from 'react'
import { cn, IconButton, useCopy } from '@/ui'
import { api } from '../../api.ts'
import { parseMarkdown } from '../../report-markdown.ts'
import { BlockContent } from '../ReportMarkdown.tsx'

export const ChatMarkdown = ({
  text,
  truncated,
  showCodeCopy = false,
  className,
}: {
  text: string
  truncated?: boolean
  showCodeCopy?: boolean
  className?: string
}) => {
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const openLink = (url: string) => void api.openExternal(url).catch(() => undefined)
  return (
    <div className={cn('select-text cursor-text', className)}>
      <div className="space-y-2.5 text-[13.5px] leading-relaxed text-ink">
        <BlockContent blocks={blocks} onOpenLink={openLink} showCodeCopy={showCodeCopy} />
      </div>
      {truncated && (
        <div className="mt-1.5 text-[11px] text-faint select-none">内容较长，已截断显示</div>
      )}
    </div>
  )
}

export const ChatCopyButton = ({ text, className }: { text: string; className?: string }) => {
  const { copied, copy } = useCopy()
  return (
    <IconButton
      size="xs"
      tooltip={copied ? '已复制' : '复制'}
      tooltipSide="top"
      aria-label="复制"
      onClick={() => void copy(text, '')}
      className={cn('h-6 w-6 text-faint select-none hover:text-ink', className)}
    >
      {copied ? <Check className="text-accent" /> : <Copy />}
    </IconButton>
  )
}
