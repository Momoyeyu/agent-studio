import { Check, Image as ImageIcon, LoaderCircle, Pencil } from 'lucide-react'
import { memo, useMemo } from 'react'
import { IconButton } from '@/ui'
import type { ChatSessionSegment, ChatTimelineItem } from '../../../../shared/chat-types.ts'
import { api } from '../../api.ts'
import { parseMarkdown } from '../../report-markdown.ts'
import { type ClipboardPreviewScope, extractClipboardPaths } from '../../task-storage-path.ts'
import { BlockContent } from '../ReportMarkdown.tsx'
import { ChatErrorRow } from './ChatErrorRow.tsx'
import { ChatCopyButton, ChatMarkdown } from './ChatMarkdown.tsx'
import { ChatNodeMessageCard, OutgoingMessageRow } from './ChatNodeMessageCard.tsx'
import { ChatProcessGroup } from './ChatProcessGroup.tsx'
import { SegmentDivider } from './ChatSegmentDivider.tsx'
import { ChatSystemRow } from './ChatSystemRow.tsx'
import { ChatThinkingIndicator } from './ChatThinkingIndicator.tsx'
import { ChatWorkFold } from './ChatWorkFold.tsx'
import { type ChatBrandProfile, resolveChatBrandProfile } from './chat-brand.ts'
import { ChatNodeScopeContext } from './chat-disclosure-scope.ts'
import type { LocalChatEcho } from './chat-echo.ts'
import { CHAT_STATUS_SLOT_CLASS } from './chat-layout.ts'
import {
  type ChatNodeLookup,
  type ChatTimelineEntry,
  chatDeliveryKey,
  shouldShowTurnIndicator,
} from './chat-node-messages.ts'
import { timelineDividerData } from './chat-segment-divider.ts'
import { buildChatTurns, type ChatTurn, flattenTurnEntries } from './chat-turns.ts'
import { stripImageManifest } from './composer-doc.ts'
import { useClipboardImagePreview } from './use-clipboard-preview.ts'

const ClipboardImageThumb = ({ filePath }: { filePath: string }) => {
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
        {fileName}
      </span>
    </div>
  )
}

const ECHO_STATUS_LABELS: Record<LocalChatEcho['status'], string> = {
  sending: '发送中',
  queued: '已排队',
  pending_sync: '已发送，等待记录同步',
}

const EchoStatusIcon = ({ status }: { status: LocalChatEcho['status'] }) => (
  <span
    role="status"
    aria-label={ECHO_STATUS_LABELS[status]}
    title={ECHO_STATUS_LABELS[status]}
    className="inline-flex items-center text-faint select-none"
  >
    {status === 'sending' && (
      <LoaderCircle size={12} className="motion-safe:animate-spin" aria-hidden="true" />
    )}
    {status === 'queued' && ECHO_STATUS_LABELS.queued}
    {status === 'pending_sync' && <Check size={12} aria-hidden="true" />}
  </span>
)

const PromptActions = ({
  text,
  status,
  onEditPrompt,
}: {
  text: string
  status?: LocalChatEcho['status']
  onEditPrompt?: (text: string) => void
}) => (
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
)

const UserBubble = memo(function UserBubble({
  text,
  status,
  clipboardScope,
  brand,
  onEditPrompt,
}: {
  text: string
  status?: LocalChatEcho['status']
  clipboardScope: ClipboardPreviewScope
  brand: ChatBrandProfile
  onEditPrompt?: (text: string) => void
}) {
  const images = useMemo(() => extractClipboardPaths(text, clipboardScope), [text, clipboardScope])
  const displayText = useMemo(() => stripImageManifest(text), [text])
  const blocks = useMemo(() => parseMarkdown(displayText), [displayText])
  const openLink = (url: string) => void api.openExternal(url).catch(() => undefined)
  const thumbs = images.length > 0 && (
    <div className="flex flex-wrap gap-2 select-none">
      {images.map((filePath) => (
        <ClipboardImageThumb key={filePath} filePath={filePath} />
      ))}
    </div>
  )
  if (brand.userStyle === 'prompt-strip') {
    return (
      <div
        className="group/prompt grid min-w-0 grid-cols-1 gap-x-3 gap-y-1 rounded-as-md border border-line bg-fill-1 px-3.5 py-2.5 @[480px]/chat:grid-cols-[minmax(0,1fr)_auto]"
        data-chat-prompt-style="prompt-strip"
      >
        {blocks.length > 0 && (
          <div className="col-start-1 flex min-w-0 items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-[1px] shrink-0 font-mono text-[14px] leading-relaxed text-[var(--chat-brand)] select-none"
            >
              {brand.promptGlyph}
            </span>
            <div className="min-w-0 flex-1 space-y-2 text-[14px] leading-relaxed break-words text-ink select-text cursor-text">
              <BlockContent blocks={blocks} onOpenLink={openLink} images={images} />
            </div>
          </div>
        )}
        {thumbs && (
          <div className={blocks.length > 0 ? 'col-start-1 pl-5' : 'col-start-1'}>{thumbs}</div>
        )}
        <div className="flex justify-end opacity-70 transition-opacity group-hover/prompt:opacity-100 focus-within:opacity-100 @[480px]/chat:col-start-2 @[480px]/chat:row-start-1">
          <PromptActions text={displayText} status={status} onEditPrompt={onEditPrompt} />
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-col items-end gap-1" data-chat-prompt-style="card">
      {blocks.length > 0 && (
        <div className="max-w-[85%] space-y-2 rounded-[var(--as-radius-lg)] border border-line bg-[var(--chat-brand-soft)] px-4 py-3 text-[14px] leading-relaxed break-words text-ink select-text cursor-text">
          <BlockContent blocks={blocks} onOpenLink={openLink} images={images} />
        </div>
      )}
      {thumbs && <div className="flex max-w-[85%] justify-end">{thumbs}</div>}
      <PromptActions text={displayText} status={status} onEditPrompt={onEditPrompt} />
    </div>
  )
})

const AssistantResult = memo(function AssistantResult({ item }: { item: ChatTimelineItem }) {
  const isCommentary = item.turn_role === 'process'
  return (
    <div className="group/msg">
      <ChatMarkdown text={item.text} truncated={item.truncated} showCodeCopy={!isCommentary} />
      {!isCommentary && (
        <div className="mt-1 flex items-center opacity-0 transition-opacity select-none focus-within:opacity-100 group-hover/msg:opacity-100">
          <ChatCopyButton text={item.text} />
        </div>
      )}
    </div>
  )
})

interface EntryBodyProps {
  entry: ChatTimelineEntry
  clipboardScope: ClipboardPreviewScope
  nodes: readonly ChatNodeLookup[]
  brand: ChatBrandProfile
  live: boolean
  onSelectNode?: (nodeId: string) => void
  onEditPrompt?: (text: string) => void
}

const EntryBody = ({
  entry,
  clipboardScope,
  nodes,
  brand,
  live,
  onSelectNode,
  onEditPrompt,
}: EntryBodyProps) => {
  if (entry.kind === 'process') {
    return (
      <ChatProcessGroup
        items={entry.items}
        hasTrailingError={entry.hasTrailingError}
        nodes={nodes}
        onSelectNode={onSelectNode}
        disclosureKey={entry.key}
        live={live}
      />
    )
  }
  const { item } = entry
  if (item.error) return <ChatErrorRow error={item.error} />
  const divider = timelineDividerData(item)
  if (divider) return <SegmentDivider segment={divider} disclosureKey={`divider:${item.id}`} />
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
  if (item.kind === 'user') {
    return (
      <UserBubble
        text={item.text}
        clipboardScope={clipboardScope}
        brand={brand}
        onEditPrompt={onEditPrompt}
      />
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
  return <ChatSystemRow text={item.text} disclosureKey={`system:${item.id}`} />
}

const TurnView = ({
  turn,
  clipboardScope,
  nodes,
  brand,
  onSelectNode,
  onEditPrompt,
}: {
  turn: ChatTurn
  clipboardScope: ClipboardPreviewScope
  nodes: readonly ChatNodeLookup[]
  brand: ChatBrandProfile
  onSelectNode?: (nodeId: string) => void
  onEditPrompt?: (text: string) => void
}) => (
  <div className="space-y-3" data-chat-turn={turn.kind}>
    {turn.prompt && (
      <EntryBody
        entry={{ key: turn.prompt.id, kind: 'item', item: turn.prompt }}
        clipboardScope={clipboardScope}
        nodes={nodes}
        brand={brand}
        live={false}
        onSelectNode={onSelectNode}
        onEditPrompt={onEditPrompt}
      />
    )}
    {turn.blocks.map((block) =>
      block.kind === 'work-fold' ? (
        <ChatWorkFold
          key={block.key}
          entries={block.entries}
          summary={block.summary}
          workedMs={turn.workedMs}
          disclosureKey={block.key}
          nodes={nodes}
          onSelectNode={onSelectNode}
        />
      ) : (
        <EntryBody
          key={block.key}
          entry={block.entry}
          clipboardScope={clipboardScope}
          nodes={nodes}
          brand={brand}
          live={turn.isLive}
          onSelectNode={onSelectNode}
          onEditPrompt={onEditPrompt}
        />
      )
    )}
  </div>
)

interface ChatTimelineProps {
  nodeId?: string
  items: ChatTimelineItem[]
  segments: ChatSessionSegment[]
  echoes: LocalChatEcho[]
  clipboardScope: ClipboardPreviewScope
  nodes: readonly ChatNodeLookup[]
  cliFamily?: string | null
  turnActive?: boolean
  onSelectNode?: (nodeId: string) => void
  onEditPrompt?: (text: string) => void
}

export const ChatTimeline = memo(function ChatTimeline({
  nodeId,
  items,
  segments,
  echoes,
  clipboardScope,
  nodes,
  cliFamily,
  turnActive = false,
  onSelectNode,
  onEditPrompt,
}: ChatTimelineProps) {
  const turns = useMemo(() => buildChatTurns(items, { turnActive }), [items, turnActive])
  const brand = useMemo(
    () => resolveChatBrandProfile({ cliFamily, segments }),
    [cliFamily, segments]
  )
  const segmentById = useMemo(() => new Map(segments.map((s) => [s.id, s])), [segments])
  const showTurnIndicator = shouldShowTurnIndicator(flattenTurnEntries(turns), turnActive)
  let lastSegmentId: string | null = null

  return (
    <ChatNodeScopeContext.Provider value={nodeId ?? null}>
      <div className="space-y-4 select-text" data-chat-brand={brand.family}>
        {turns.map((turn) => {
          const segment =
            turn.segmentId && turn.segmentId !== lastSegmentId
              ? segmentById.get(turn.segmentId)
              : undefined
          if (turn.segmentId) lastSegmentId = turn.segmentId
          return (
            <div key={turn.key} data-chat-turn-row="" className="space-y-3">
              {segment && (
                <SegmentDivider segment={segment} disclosureKey={`segment:${segment.id}`} />
              )}
              <TurnView
                turn={turn}
                clipboardScope={clipboardScope}
                nodes={nodes}
                brand={brand}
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
            clipboardScope={clipboardScope}
            brand={brand}
            onEditPrompt={echo.status === 'queued' ? undefined : onEditPrompt}
          />
        ))}
        {turnActive && (
          <div className={CHAT_STATUS_SLOT_CLASS} data-chat-status-slot="tail">
            {showTurnIndicator && <ChatThinkingIndicator />}
          </div>
        )}
      </div>
    </ChatNodeScopeContext.Provider>
  )
})
