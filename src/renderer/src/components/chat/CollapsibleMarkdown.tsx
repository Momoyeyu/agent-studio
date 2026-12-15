import { useMemo, useState } from 'react'
import { cn } from '@/ui'
import { api } from '../../api.ts'
import { parseMarkdown } from '../../report-markdown.ts'
import { BlockContent } from '../ReportMarkdown.tsx'
import { isLongChatMarkdown } from './chat-node-messages.ts'

export const CollapsibleMarkdown = ({
  text,
  truncated,
  showCodeCopy = false,
  fadeClassName = 'from-panel',
}: {
  text: string
  truncated?: boolean
  showCodeCopy?: boolean
  fadeClassName?: string
}) => {
  const [expanded, setExpanded] = useState(false)
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const isLong = isLongChatMarkdown(text)
  const openLink = (url: string) => void api.openExternal(url).catch(() => undefined)
  return (
    <div className="relative">
      <div
        className={cn(
          'space-y-2.5 text-[13.5px] leading-relaxed text-ink',
          isLong && !expanded && 'max-h-[280px] overflow-hidden'
        )}
      >
        <BlockContent blocks={blocks} onOpenLink={openLink} showCodeCopy={showCodeCopy} />
      </div>
      {isLong && !expanded && (
        <div
          className={cn(
            'pointer-events-none absolute inset-x-0 bottom-6 h-14 bg-gradient-to-t to-transparent',
            fadeClassName
          )}
        />
      )}
      {(isLong || truncated) && (
        <div className="mt-1.5 flex items-center gap-3">
          {isLong && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="text-[12px] text-accent hover:underline"
            >
              {expanded ? '收起' : '展开全文'}
            </button>
          )}
          {truncated && <span className="text-[11px] text-faint">内容较长，已截断显示</span>}
        </div>
      )}
    </div>
  )
}
