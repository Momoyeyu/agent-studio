import { ChevronDown, ChevronRight, CircleAlert, LoaderCircle, Wrench } from 'lucide-react'
import { useState } from 'react'
import { cn } from '@/ui'
import type { ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { ChatMarkdown } from './ChatMarkdown.tsx'
import { OutgoingMessageRow } from './ChatNodeMessageCard.tsx'
import { type ChatNodeLookup, summarizeChatProcess } from './chat-node-messages.ts'

const toolStatusLabel = (status: string | undefined): string => {
  if (status === 'running') return '运行中'
  if (status === 'error') return '失败'
  return ''
}

const ToolStepDetail = ({ item }: { item: ChatTimelineItem }) => {
  const tool = item.tool
  const statusText = toolStatusLabel(tool?.status)
  return (
    <div className="space-y-1 pl-1 select-text cursor-text">
      <div className="flex items-center gap-2 text-[12px]">
        <span className={cn('font-mono', tool?.status === 'error' ? 'text-danger' : 'text-ink')}>
          {tool?.name ?? 'tool'}
        </span>
        {statusText && (
          <span className={tool?.status === 'error' ? 'text-danger' : 'text-faint'}>
            {statusText}
          </span>
        )}
      </div>
      {tool?.summary && <div className="text-[12px] break-words text-muted">{tool.summary}</div>}
      {tool?.input_excerpt && (
        <pre className="as-scroll overflow-x-auto rounded-[4px] bg-fill-1 p-2 font-mono text-[11.5px] text-muted">
          {tool.input_excerpt}
        </pre>
      )}
      {tool?.output_tail && (
        <pre className="as-scroll overflow-x-auto rounded-[4px] bg-fill-1 p-2 font-mono text-[11.5px] text-faint">
          {tool.output_tail}
        </pre>
      )}
    </div>
  )
}

const ProcessStep = ({
  item,
  nodes,
  onSelectNode,
}: {
  item: ChatTimelineItem
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
}) => {
  if (item.outgoing) {
    return <OutgoingMessageRow outgoing={item.outgoing} nodes={nodes} onSelectNode={onSelectNode} />
  }
  if (item.kind === 'tool_call') return <ToolStepDetail item={item} />
  if (item.kind === 'thinking') {
    return (
      <div className="pl-1 text-[12px] whitespace-pre-wrap text-muted select-text cursor-text">
        {item.text}
      </div>
    )
  }
  return <ChatMarkdown text={item.text} truncated={item.truncated} />
}

const ProcessIcon = ({ running, failed }: { running: boolean; failed: boolean }) => {
  if (running) {
    return (
      <LoaderCircle
        size={13}
        aria-hidden="true"
        className="shrink-0 text-accent motion-safe:animate-spin"
      />
    )
  }
  if (failed) {
    return <CircleAlert size={13} aria-label="有步骤失败" className="shrink-0 text-danger" />
  }
  return <Wrench size={12} aria-hidden="true" className="shrink-0 text-faint" />
}

export const ChatProcessGroup = ({
  items,
  hasTrailingError,
  nodes,
  onSelectNode,
}: {
  items: ChatTimelineItem[]
  hasTrailingError?: boolean
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
}) => {
  const [open, setOpen] = useState(false)
  const summary = summarizeChatProcess(items, { hasTrailingError })
  return (
    <div className="-mx-1">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--as-radius-sm)] px-1 py-1 text-left text-[12px] text-muted transition-colors select-none hover:bg-fill-1/80 hover:text-ink"
      >
        <ProcessIcon running={summary.running} failed={summary.failed} />
        <span
          className={cn(
            'min-w-0 truncate',
            summary.errorTitle ? 'shrink-0' : 'flex-1',
            summary.failed && !summary.running && 'text-ink/80'
          )}
        >
          {summary.label}
        </span>
        {summary.errorTitle && (
          <span className="min-w-0 flex-1 truncate text-danger">· {summary.errorTitle}</span>
        )}
        {open ? (
          <ChevronDown size={12} aria-hidden="true" className="shrink-0 text-faint" />
        ) : (
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-faint" />
        )}
      </button>
      {open && (
        <div className="mt-1 ml-[7px] space-y-2.5 border-l border-line/70 py-1 pl-3 select-text cursor-text">
          {items.map((item) => (
            <ProcessStep key={item.id} item={item} nodes={nodes} onSelectNode={onSelectNode} />
          ))}
        </div>
      )}
    </div>
  )
}
