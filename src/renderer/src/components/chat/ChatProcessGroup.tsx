import { Brain, ChevronRight, CircleAlert, LoaderCircle } from 'lucide-react'
import { cn } from '@/ui'
import type { ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { ChatMarkdown } from './ChatMarkdown.tsx'
import { OutgoingMessageRow } from './ChatNodeMessageCard.tsx'
import { ChatToolIcon } from './ChatToolIcon.tsx'
import { useChatRowDisclosure } from './chat-disclosure-scope.ts'
import type { ChatNodeLookup } from './chat-node-messages.ts'
import { chatToolIcon, chatToolTarget, chatToolVerb, summarizeToolRun } from './chat-tool-meta.ts'

const ToolStepDetail = ({ item, live }: { item: ChatTimelineItem; live: boolean }) => {
  const tool = item.tool
  const name = tool?.name ?? 'tool'
  const target = tool ? chatToolTarget(tool) : ''
  const isRunning = live && tool?.status === 'running'
  const isError = tool?.status === 'error'
  return (
    <div className="space-y-1 select-text cursor-text">
      <div className="flex min-w-0 items-center gap-1.5 text-[12px]">
        {isRunning ? (
          <LoaderCircle
            size={12}
            strokeWidth={1.75}
            aria-hidden="true"
            className="shrink-0 text-[var(--chat-brand)] motion-safe:animate-spin"
          />
        ) : (
          <ChatToolIcon
            name={chatToolIcon(name)}
            className={isError ? 'text-danger' : 'text-faint'}
          />
        )}
        <span className={cn('shrink-0 font-medium', isError ? 'text-danger' : 'text-muted')}>
          {chatToolVerb(name)}
        </span>
        {target ? (
          <>
            <span
              className={cn(
                'min-w-0 truncate font-mono text-[11.5px]',
                isError ? 'text-danger/90' : 'text-ink/85'
              )}
              title={target}
            >
              {target}
            </span>
            <span className="sr-only">{name}</span>
          </>
        ) : (
          <span
            className={cn(
              'min-w-0 truncate font-mono text-[11.5px]',
              isError ? 'text-danger' : 'text-ink/85'
            )}
          >
            {name}
          </span>
        )}
      </div>
      {tool?.input_excerpt && (
        <pre className="as-scroll ml-[18px] overflow-x-auto rounded-[var(--as-radius-xs)] bg-fill-1 p-2 font-mono text-[11.5px] text-muted">
          {tool.input_excerpt}
        </pre>
      )}
      {tool?.output_tail && (
        <pre
          className={cn(
            'as-scroll ml-[18px] max-h-[240px] overflow-auto rounded-[var(--as-radius-xs)] bg-fill-1 p-2 font-mono text-[11.5px]',
            isError ? 'text-danger/85' : 'text-faint'
          )}
        >
          {tool.output_tail}
        </pre>
      )}
    </div>
  )
}

const ProcessStep = ({
  item,
  live,
  nodes,
  onSelectNode,
}: {
  item: ChatTimelineItem
  live: boolean
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
}) => {
  if (item.outgoing) {
    return (
      <OutgoingMessageRow
        outgoing={item.outgoing}
        nodes={nodes}
        onSelectNode={onSelectNode}
        disclosureKey={`outgoing:${item.id}`}
      />
    )
  }
  if (item.kind === 'tool_call') return <ToolStepDetail item={item} live={live} />
  if (item.kind === 'thinking') {
    return (
      <div className="flex gap-1.5 text-[12px] text-muted select-text cursor-text">
        <Brain
          size={12}
          strokeWidth={1.75}
          aria-hidden="true"
          className="mt-1 shrink-0 text-faint"
        />
        <div className="min-w-0 whitespace-pre-wrap italic text-muted/90">{item.text}</div>
      </div>
    )
  }
  return <ChatMarkdown text={item.text} truncated={item.truncated} />
}

const ProcessLeadIcon = ({
  running,
  failed,
  icon,
}: {
  running: boolean
  failed: boolean
  icon: ReturnType<typeof summarizeToolRun>['icon']
}) => {
  if (running) {
    return (
      <LoaderCircle
        size={13}
        strokeWidth={1.75}
        aria-hidden="true"
        className="shrink-0 text-[var(--chat-brand)] motion-safe:animate-spin"
      />
    )
  }
  if (failed) {
    return (
      <CircleAlert
        size={13}
        strokeWidth={1.75}
        aria-label="有步骤失败"
        className="shrink-0 text-danger"
      />
    )
  }
  return <ChatToolIcon name={icon} size={12} className="text-faint" />
}

export const ChatProcessGroup = ({
  items,
  hasTrailingError,
  nodes,
  onSelectNode,
  disclosureKey,
  live = false,
  nested = false,
}: {
  items: ChatTimelineItem[]
  hasTrailingError?: boolean
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
  disclosureKey?: string
  live?: boolean
  nested?: boolean
}) => {
  const { open, toggle } = useChatRowDisclosure(disclosureKey)
  const summary = summarizeToolRun(items, { live, hasTrailingError })
  return (
    <div className={nested ? undefined : '-mx-1'}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--as-radius-sm)] px-1 py-1 text-left text-[12px] text-muted transition-colors select-none hover:bg-fill-1/80 hover:text-ink"
      >
        <ProcessLeadIcon running={summary.running} failed={summary.failed} icon={summary.icon} />
        <span
          className={cn(
            'min-w-0 truncate',
            summary.errorTitle ? 'shrink-0' : 'flex-1',
            summary.running && 'text-ink/85',
            summary.failed && !summary.running && 'text-ink/80'
          )}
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
        <div className="mt-1 ml-[7px] space-y-2.5 border-l border-line/70 py-1 pl-3 select-text cursor-text">
          {items.map((item) => (
            <ProcessStep
              key={item.id}
              item={item}
              live={live}
              nodes={nodes}
              onSelectNode={onSelectNode}
            />
          ))}
        </div>
      )}
    </div>
  )
}
