import {
  Check,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  LoaderCircle,
  Sparkles,
  Wrench,
} from 'lucide-react'
import { memo, useEffect, useMemo, useState } from 'react'
import { cn } from '@/ui'
import type { ChatSessionSegment, ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { api } from '../../api.ts'
import { parseMarkdown } from '../../report-markdown.ts'
import { BlockContent } from '../ReportMarkdown.tsx'
import { ChatSystemRow } from './ChatSystemRow.tsx'
import type { LocalChatEcho } from './chat-echo.ts'

const CLIPBOARD_REL_RE =
  /(?:^|[\s"'`(])(\.agent-studio\/tasks\/[A-Za-z0-9_-]+\/clipboard\/\d{8}-\d{6}-[a-z0-9]{4,16}\.png)/gi

export const extractClipboardPaths = (text: string): string[] => {
  const found = new Set<string>()
  for (const match of text.matchAll(CLIPBOARD_REL_RE)) {
    if (match[1]) found.add(match[1])
  }
  return [...found]
}

type PreviewFn = (input: { filePath: string }) => Promise<{ dataUrl: string | null }>

const loadPreview = async (filePath: string): Promise<string | null> => {
  const fn = (api as unknown as { previewClipboardImage?: PreviewFn }).previewClipboardImage
  if (typeof fn !== 'function') return null
  try {
    const result = await fn({ filePath })
    return result?.dataUrl ?? null
  } catch {
    return null
  }
}

export const ClipboardImageThumb = ({
  filePath,
  label,
  onRemove,
}: {
  filePath: string
  label?: string
  onRemove?: () => void
}) => {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const fileName = filePath.split(/[\\/]/).pop() ?? filePath
  useEffect(() => {
    let active = true
    void loadPreview(filePath).then((url) => {
      if (active && url) setDataUrl(url)
    })
    return () => {
      active = false
    }
  }, [filePath])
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
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label="移除图片"
          className="rounded-[4px] px-1.5 py-0.5 text-[11px] text-muted hover:bg-fill-2 hover:text-ink"
        >
          ×
        </button>
      )}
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
          'flex items-center gap-1.5 rounded-full border border-line bg-fill-1 px-3 py-1 text-[11.5px] text-faint',
          segment.note && 'cursor-pointer hover:text-muted'
        )}
      >
        <Sparkles size={11} aria-hidden="true" />
        <span>{segmentTitle(segment)}</span>
        {segment.note && (open ? <ChevronDown size={11} /> : <ChevronRight size={11} />)}
      </button>
      {open && segment.note && (
        <div className="max-w-xl rounded-[var(--as-radius-sm)] border border-line bg-panel px-3 py-2 text-[12px] whitespace-pre-wrap text-muted">
          {segment.note}
        </div>
      )}
    </div>
  )
}

const AssistantMessage = ({ text, truncated }: { text: string; truncated?: boolean }) => {
  const [expanded, setExpanded] = useState(false)
  const blocks = useMemo(() => parseMarkdown(text), [text])
  const isLong = text.length > 1200 || text.split('\n').length > 18
  const openLink = (url: string) => void api.openExternal(url).catch(() => undefined)
  return (
    <div className="relative">
      <div
        className={cn(
          'space-y-2.5 text-[13.5px] leading-relaxed text-ink',
          isLong && !expanded && 'max-h-[280px] overflow-hidden'
        )}
      >
        <BlockContent blocks={blocks} onOpenLink={openLink} showCodeCopy />
      </div>
      {isLong && !expanded && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 h-14 bg-gradient-to-t from-panel to-transparent" />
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

const toolStatusLabel = (status: string | undefined): string => {
  if (status === 'running') return '运行中'
  if (status === 'error') return '失败'
  return ''
}

const ToolStepDetail = ({ item }: { item: ChatTimelineItem }) => {
  const tool = item.tool
  const statusText = toolStatusLabel(tool?.status)
  return (
    <div className="space-y-1 border-l border-line pl-3">
      <div className="flex items-center gap-2 text-[12px]">
        <span className={cn('font-mono', tool?.status === 'error' ? 'text-danger' : 'text-ink')}>
          {tool?.name ?? 'tool'}
        </span>
        {statusText && <span className="text-faint">{statusText}</span>}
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

const ToolGroup = ({ items }: { items: ChatTimelineItem[] }) => {
  const [open, setOpen] = useState(false)
  const runningCount = items.filter((i) => i.tool?.status === 'running').length
  const label =
    items.length === 1
      ? items[0]?.tool?.summary || items[0]?.tool?.name || '1 个步骤'
      : `${items.length} 个步骤`
  return (
    <div className="rounded-[var(--as-radius-sm)] border border-line/80 bg-fill-1/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-muted hover:text-ink"
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Wrench size={12} aria-hidden="true" className="text-faint" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {runningCount > 0 && <span className="text-[11px] text-accent">执行中…</span>}
      </button>
      {open && (
        <div className="space-y-2.5 border-t border-line/70 px-3 py-2.5">
          {items.map((item) => (
            <ToolStepDetail key={item.id} item={item} />
          ))}
        </div>
      )}
    </div>
  )
}

const ThinkingRow = ({ text }: { text: string }) => {
  const [open, setOpen] = useState(false)
  const firstLine = text.trim().split('\n')[0] ?? ''
  return (
    <div className="text-[12px] text-faint">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 text-left hover:text-muted"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className="truncate italic">{firstLine ? `思考：${firstLine}` : '思考过程'}</span>
      </button>
      {open && (
        <div className="mt-1 border-l border-line pl-3 whitespace-pre-wrap text-muted">{text}</div>
      )}
    </div>
  )
}

const EchoStatusIcon = ({ status }: { status: LocalChatEcho['status'] }) => (
  <span
    role="status"
    aria-label={status === 'sending' ? '发送中' : '已发送，等待记录同步'}
    title={status === 'sending' ? '发送中' : '已发送，等待记录同步'}
    className="inline-flex items-center text-faint"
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
}: {
  text: string
  status?: LocalChatEcho['status']
  projectRootDir: string | null
}) => {
  const images = useMemo(() => extractClipboardPaths(text), [text])
  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="max-w-[85%] rounded-[var(--as-radius-lg)] border border-line bg-accent-soft px-3.5 py-2.5 text-[13.5px] leading-relaxed break-words whitespace-pre-wrap text-ink">
        {text}
      </div>
      {images.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-2">
          {images.map((rel) => (
            <ClipboardImageThumb
              key={rel}
              filePath={projectRootDir ? `${projectRootDir}/${rel}` : rel}
              label={rel}
            />
          ))}
        </div>
      )}
      {status && <EchoStatusIcon status={status} />}
    </div>
  )
}

type TimelineEntry =
  | { key: string; kind: 'item'; item: ChatTimelineItem }
  | { key: string; kind: 'tools'; items: ChatTimelineItem[] }

const buildEntries = (items: ChatTimelineItem[]): TimelineEntry[] => {
  const entries: TimelineEntry[] = []
  let toolBucket: ChatTimelineItem[] = []
  let toolGroupKey: string | null = null
  const flushTools = () => {
    if (toolBucket.length === 0) return
    entries.push({
      key: `tools:${toolBucket[0]?.id ?? entries.length}`,
      kind: 'tools',
      items: toolBucket,
    })
    toolBucket = []
    toolGroupKey = null
  }
  for (const item of items) {
    if (item.kind === 'tool_call') {
      const groupKey = item.group_id ?? `solo:${item.id}`
      if (toolGroupKey && toolGroupKey !== groupKey) flushTools()
      toolGroupKey = groupKey
      toolBucket.push(item)
      continue
    }
    flushTools()
    entries.push({ key: item.id, kind: 'item', item })
  }
  flushTools()
  return entries
}

const EntryBody = ({
  entry,
  projectRootDir,
}: {
  entry: TimelineEntry
  projectRootDir: string | null
}) => {
  if (entry.kind === 'tools') return <ToolGroup items={entry.items} />
  const { item } = entry
  if (item.kind === 'user') {
    return <UserBubble text={item.text} projectRootDir={projectRootDir} />
  }
  if (item.kind === 'assistant') {
    return <AssistantMessage text={item.text} truncated={item.truncated} />
  }
  if (item.kind === 'thinking') return <ThinkingRow text={item.text} />
  return <ChatSystemRow text={item.text} />
}

interface ChatTimelineProps {
  items: ChatTimelineItem[]
  segments: ChatSessionSegment[]
  echoes: LocalChatEcho[]
  projectRootDir: string | null
}

export const ChatTimeline = memo(function ChatTimeline({
  items,
  segments,
  echoes,
  projectRootDir,
}: ChatTimelineProps) {
  const entries = useMemo(() => buildEntries(items), [items])
  const segmentById = useMemo(() => new Map(segments.map((s) => [s.id, s])), [segments])
  let lastSegmentId: string | null = null

  return (
    <div className="space-y-3.5">
      {entries.map((entry) => {
        const first = entry.kind === 'item' ? entry.item : entry.items[0]
        const segId = first?.segment_id ?? null
        const segment = segId && segId !== lastSegmentId ? segmentById.get(segId) : undefined
        if (segId) lastSegmentId = segId
        return (
          <div key={entry.key}>
            {segment && <SegmentDivider segment={segment} />}
            <EntryBody entry={entry} projectRootDir={projectRootDir} />
          </div>
        )
      })}
      {echoes.map((echo) => (
        <UserBubble
          key={echo.local_id}
          text={echo.text}
          status={echo.status}
          projectRootDir={projectRootDir}
        />
      ))}
    </div>
  )
})
