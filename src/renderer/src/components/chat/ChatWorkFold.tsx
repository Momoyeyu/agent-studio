import { ChevronRight, CircleAlert, Timer } from 'lucide-react'
import { cn } from '@/ui'
import { ChatMarkdown } from './ChatMarkdown.tsx'
import { ChatProcessGroup } from './ChatProcessGroup.tsx'
import { ChatToolIcon } from './ChatToolIcon.tsx'
import { useChatRowDisclosure } from './chat-disclosure-scope.ts'
import type { ChatNodeLookup, ChatTimelineEntry } from './chat-node-messages.ts'
import type { ChatToolRunSummary } from './chat-tool-meta.ts'
import { formatWorkedDuration } from './chat-turns.ts'

const FoldedEntry = ({
  entry,
  nodes,
  onSelectNode,
}: {
  entry: ChatTimelineEntry
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
}) => {
  if (entry.kind === 'process') {
    return (
      <ChatProcessGroup
        items={entry.items}
        hasTrailingError={entry.hasTrailingError}
        nodes={nodes}
        onSelectNode={onSelectNode}
        disclosureKey={entry.key}
        live={false}
        nested
      />
    )
  }
  return <ChatMarkdown text={entry.item.text} truncated={entry.item.truncated} />
}

export const ChatWorkFold = ({
  entries,
  summary,
  workedMs,
  disclosureKey,
  nodes,
  onSelectNode,
}: {
  entries: ChatTimelineEntry[]
  summary: ChatToolRunSummary
  workedMs: number | null
  disclosureKey: string
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
}) => {
  const { open, toggle } = useChatRowDisclosure(disclosureKey)
  const duration = workedMs !== null ? `已工作 ${formatWorkedDuration(workedMs)}` : null
  return (
    <div className="-mx-1" data-chat-work-fold="settled">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--as-radius-sm)] px-1 py-1 text-left text-[12px] text-muted transition-colors select-none hover:bg-fill-1/80 hover:text-ink"
      >
        {summary.failed ? (
          <CircleAlert
            size={13}
            strokeWidth={1.75}
            aria-label="有步骤失败"
            className="shrink-0 text-danger"
          />
        ) : (
          <ChatToolIcon name={summary.icon} size={12} className="text-faint" />
        )}
        {duration && (
          <span className="flex shrink-0 items-center gap-1 text-faint tabular-nums">
            <Timer size={11} strokeWidth={1.75} aria-hidden="true" />
            {duration}
            <span aria-hidden="true">·</span>
          </span>
        )}
        <span
          className={cn('min-w-0 truncate', summary.errorTitle ? 'shrink-0' : 'flex-1')}
          title={summary.sentence}
        >
          {summary.sentence}
        </span>
        {summary.errorTitle && (
          <span className="min-w-0 flex-1 truncate text-danger">· {summary.errorTitle}</span>
        )}
        <ChevronRight
          size={12}
          strokeWidth={1.75}
          aria-hidden="true"
          className={cn(
            'shrink-0 text-faint transition-transform motion-reduce:transition-none',
            open && 'rotate-90'
          )}
        />
      </button>
      {open && (
        <div className="mt-1 ml-[7px] space-y-2 border-l border-line/70 py-1 pl-3">
          {entries.map((entry) => (
            <FoldedEntry key={entry.key} entry={entry} nodes={nodes} onSelectNode={onSelectNode} />
          ))}
        </div>
      )}
    </div>
  )
}
