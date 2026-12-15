import {
  Check,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  LoaderCircle,
  Pencil,
  Sparkles,
} from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { cn, IconButton } from '@/ui'
import type { ChatSessionSegment, ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { api } from '../../api.ts'
import { parseMarkdown } from '../../report-markdown.ts'
import { BlockContent } from '../ReportMarkdown.tsx'
import { ChatCopyButton, ChatMarkdown } from './ChatMarkdown.tsx'
import { ChatNodeMessageCard, OutgoingMessageRow } from './ChatNodeMessageCard.tsx'
import { ChatProcessGroup } from './ChatProcessGroup.tsx'
import { ChatSystemRow } from './ChatSystemRow.tsx'
import type { LocalChatEcho } from './chat-echo.ts'
import {
  buildChatEntries,
  type ChatNodeLookup,
  type ChatTimelineEntry,
  chatDeliveryKey,
} from './chat-node-messages.ts'
import { useClipboardImagePreview } from './use-clipboard-preview.ts'

const CLIPBOARD_REL_RE =
  /(?:^|[\s"'`(])(\.agent-studio\/tasks\/[A-Za-z0-9_-]+\/clipboard\/\d{8}-\d{6}-[a-z0-9]{4,16}\.png)/gi

export const extractClipboardPaths = (text: string): string[] => {
  const found = new Set<string>()
  for (const match of text.matchAll(CLIPBOARD_REL_RE)) {
    if (match[1]) found.add(match[1])
  }
  return [...found]
}

const ClipboardImageThumb = ({ filePath, label }: { filePath: string; label?: string }) => {
  const dataUrl = useClipboardImagePreview(filePath)
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath
  return (
    <div className="relative inline-flex max-w-[220px] items-center gap-2 overflow-hidden rounded-[var(--as-radius-sm)] border border-line bg-panel p-1.5">
      {dataUrl ? (
        <img
          src={dataUrl}
          alt={fileName}
          className="max-h-[120px] max-w-[200px] rounded-[4px] object-contain"
        />
      ) : (
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] bg-fill-2 text-muted">
          <ImageIcon size={16} aria-hidden="true" />
        </div>
      )}
      <span className="truncate font-mono text-[11px] text-muted" title={filePath}>
        {label ?? fileName}
      </span>
    </div>
  )
}

const segmentTitle = (segment: ChatSessionSegment): string => {
  if (segment.kind === 'handoff') {
    const from = segment.from_preset_id ?? '上一会话'
    return `接力 · ${from} → ${segment.preset_id}`
  }
  if (segment.kind === 'compact') return '上下文已压缩'
  if (segment.kind === 'clear') return '会话已清空，开始新对话'
  if (segment.kind === 'resume') return `已恢复会话 · ${segment.preset_id}`
  return `会话开始 · ${segment.preset_id}`
}

const SegmentDivider = ({ segment }: { segment: ChatSessionSegment }) => {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-3 flex flex-col items-center gap-1">
      <button
        type="button"
        onClick={() => segment.note && setOpen((v) => !v)}
        className={cn(
          'flex items-center gap-1.5 rounded-full border border-line bg-fill-1 px-3 py-1 text-[11.5px] text-faint select-none',
          segment.note && 'cursor-pointer hover:text-muted'
        )}
      >
        <Sparkles size={11} aria-hidden="true" />
        <span>{segmentTitle(segment)}</span>
        {segment.note && (open ? <ChevronDown size={11} /> : <ChevronRight size={11} />)}
      </button>
      {open && segment.note && (
        <div className="max-w-xl rounded-[var(--as-radius-sm)] border border-line bg-panel px-3 py-2 text-[12px] whitespace-pre-wrap text-muted select-text cursor-text">
          {segment.note}
        </div>
      )}
    </div>
  )
}

const EchoStatusIcon = ({ status }: { status: LocalChatEcho['status'] }) => (
  <span
    role="status"
    aria-label={status === 'sending' ? '发送中' : '已发送，等待记录同步'}
    title={status === 'sending' ? '发送中' : '已发送，等待记录同步'}
    className="inline-flex items-center text-faint select-none"
  >
    {status === 'sending' ? (
      <LoaderCircle size={12} className="motion-safe:animate-spin" aria-hidden="true" />
    ) : (
      <Check size={12} aria-hidden="true" />
    )}
  </span>
)

const UserBubble = ({
  text,
  status,
  projectRootDir,
  onEditPrompt,
}: {
  text: string
  status?: LocalChatEcho['status']
  projectRootDir: string | null
  onEditPrompt?: (text: string) => void
}) => {
  const images = useMemo(() => extractClipboardPaths(text), [text])
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const openLink = (url: string) => void api.openExternal(url).catch(() => undefined)
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[85%] space-y-2 rounded-[var(--as-radius-lg)] border border-line bg-accent-soft px-3.5 py-2.5 text-[13.5px] leading-relaxed break-words text-ink select-text cursor-text">
        <BlockContent blocks={blocks} onOpenLink={openLink} />
      </div>
      {images.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-2 select-none">
          {images.map((rel) => (
            <ClipboardImageThumb
              key={rel}
              filePath={projectRootDir ? `${projectRootDir}/${rel}` : rel}
              label={rel}
            />
          ))}
        </div>
      )}
      <div className="flex items-center gap-0.5 select-none">
        {status && <EchoStatusIcon status={status} />}
        {onEditPrompt && (
          <IconButton
            size="xs"
            tooltip="重新编辑"
            tooltipSide="top"
            aria-label="重新编辑"
            onClick={() => onEditPrompt(text)}
            className="h-6 w-6 text-faint hover:text-ink"
          >
            <Pencil />
          </IconButton>
        )}
        <ChatCopyButton text={text} />
      </div>
    </div>
  )
}

const AssistantResult = ({ item }: { item: ChatTimelineItem }) => (
  <div>
    <ChatMarkdown text={item.text} truncated={item.truncated} showCodeCopy />
    <div className="mt-1 flex items-center select-none">
      <ChatCopyButton text={item.text} />
    </div>
  </div>
)

interface EntryBodyProps {
  entry: ChatTimelineEntry
  projectRootDir: string | null
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
  onEditPrompt?: (text: string) => void
}

const EntryBody = ({
  entry,
  projectRootDir,
  nodes,
  onSelectNode,
  onEditPrompt,
}: EntryBodyProps) => {
  if (entry.kind === 'process') {
    return <ChatProcessGroup items={entry.items} nodes={nodes} onSelectNode={onSelectNode} />
  }
  const { item } = entry
  if (item.outgoing) {
    return <OutgoingMessageRow outgoing={item.outgoing} nodes={nodes} onSelectNode={onSelectNode} />
  }
  if (item.kind === 'user') {
    return (
      <UserBubble text={item.text} projectRootDir={projectRootDir} onEditPrompt={onEditPrompt} />
    )
  }
  if (item.kind === 'assistant') return <AssistantResult item={item} />
  if (item.deliveries?.length) {
    return (
      <div className="space-y-2">
        {item.deliveries.map((delivery) => (
          <ChatNodeMessageCard
            key={chatDeliveryKey(item.id, delivery)}
            delivery={delivery}
            createdAt={item.created_at}
            nodes={nodes}
            onSelectNode={onSelectNode}
          />
        ))}
      </div>
    )
  }
  return <ChatSystemRow text={item.text} />
}

interface ChatTimelineProps {
  items: ChatTimelineItem[]
  segments: ChatSessionSegment[]
  echoes: LocalChatEcho[]
  projectRootDir: string | null
  nodes: readonly ChatNodeLookup[]
  onSelectNode?: (nodeId: string) => void
  onEditPrompt?: (text: string) => void
}

export const ChatTimeline = memo(function ChatTimeline({
  items,
  segments,
  echoes,
  projectRootDir,
  nodes,
  onSelectNode,
  onEditPrompt,
}: ChatTimelineProps) {
  const entries = useMemo(() => buildChatEntries(items), [items])
  const segmentById = useMemo(() => new Map(segments.map((s) => [s.id, s])), [segments])
  let lastSegmentId: string | null = null

  return (
    <div className="space-y-3.5 select-text">
      {entries.map((entry) => {
        const first = entry.kind === 'item' ? entry.item : entry.items[0]
        const segId = first?.segment_id ?? null
        const segment = segId && segId !== lastSegmentId ? segmentById.get(segId) : undefined
        if (segId) lastSegmentId = segId
        return (
          <div key={entry.key}>
            {segment && <SegmentDivider segment={segment} />}
            <EntryBody
              entry={entry}
              projectRootDir={projectRootDir}
              nodes={nodes}
              onSelectNode={onSelectNode}
              onEditPrompt={onEditPrompt}
            />
          </div>
        )
      })}
      {echoes.map((echo) => (
        <UserBubble
          key={echo.local_id}
          text={echo.text}
          status={echo.status}
          projectRootDir={projectRootDir}
          onEditPrompt={onEditPrompt}
        />
      ))}
    </div>
  )
})
