import { ArrowDown, LoaderCircle, MessageSquare, TerminalSquare } from 'lucide-react'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { Button, EmptyState } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { clearReadSurface, setReadSurface } from '../../read-state.ts'
import {
  acquireChatSubscription,
  getNodeChatState,
  loadEarlierChat,
  releaseChatSubscription,
  setChatDraft,
  useChatStore,
} from '../../store-chat.ts'
import { isNodeLiveStatus } from '../../store-events.ts'
import { ChatComposer } from './ChatComposer.tsx'
import { ChatFallbackScreen } from './ChatFallbackScreen.tsx'
import { ChatTakeoverCard } from './ChatTakeoverCard.tsx'
import { ChatTimeline } from './ChatTimeline.tsx'
import { shouldShowWaitingFallback } from './chat-fallback-screen.ts'
import { CHAT_COLUMN_CLASS, CHAT_GUTTER_CLASS } from './chat-layout.ts'
import { hasOpenChatOverlay, shouldInterruptOnEscape } from './composer-action.ts'

type NodeChatState = ReturnType<typeof useChatStore>

const NEAR_BOTTOM_PX = 48
const NEAR_TOP_PX = 80

const isScrolledToBottom = (el: HTMLElement): boolean =>
  el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX

const useChatAutoScroll = (node: AgentNode, chat: NodeChatState) => {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const atBottomRef = useRef(true)
  const prependHeightRef = useRef<number | null>(null)
  const lastHeightRef = useRef<number | null>(null)
  const [hasNewBelow, setHasNewBelow] = useState(false)
  const nodeId = node.id
  const turnActive = node.status === 'running' || node.status === 'starting'

  useEffect(() => {
    acquireChatSubscription(nodeId)
    atBottomRef.current = true
    lastHeightRef.current = null
    setHasNewBelow(false)
    setReadSurface(nodeId, 'chat', true)
    return () => {
      clearReadSurface(nodeId, 'chat')
      releaseChatSubscription(nodeId)
    }
  }, [nodeId])

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-pin scroll after screen, loading, or turn-indicator commits change DOM height
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const prevHeight = lastHeightRef.current
    lastHeightRef.current = el.scrollHeight
    if (prependHeightRef.current !== null) {
      const prependedFrom = prependHeightRef.current
      prependHeightRef.current = null
      el.scrollTop += el.scrollHeight - prependedFrom
      return
    }
    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight
      setReadSurface(nodeId, 'chat', true)
    } else if (prevHeight !== null && el.scrollHeight > prevHeight) {
      setHasNewBelow(true)
    }
  }, [nodeId, turnActive, chat.loading, chat.items, chat.echoes, chat.fallbackScreen])

  const handleScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = isScrolledToBottom(el)
    atBottomRef.current = atBottom
    setReadSurface(nodeId, 'chat', atBottom)
    if (atBottom) setHasNewBelow(false)
    if (el.scrollTop < NEAR_TOP_PX && chat.hasMore && !chat.loadingMore) {
      prependHeightRef.current = el.scrollHeight
      void loadEarlierChat(nodeId)
    }
  }

  const jumpToBottom = () => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    atBottomRef.current = true
    setHasNewBelow(false)
    setReadSurface(nodeId, 'chat', true)
  }

  return { scrollRef, hasNewBelow, handleScroll, jumpToBottom }
}

const ChatCapabilityNotice = ({
  nodeId,
  chat,
  onOpenTerminal,
}: {
  nodeId: string
  chat: NodeChatState
  onOpenTerminal: () => void
}) => {
  if (chat.capability === 'terminal_fallback') {
    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-3 rounded-[var(--as-radius-sm)] border border-line bg-fill-1 px-3 py-2 text-[12px] text-muted">
          <span>该 CLI 暂不支持结构化对话视图，以下为实时终端画面</span>
          <Button size="sm" variant="ghost" onClick={onOpenTerminal}>
            查看终端
          </Button>
        </div>
        <ChatFallbackScreen nodeId={nodeId} screen={chat.fallbackScreen} />
      </div>
    )
  }
  if (chat.capability === 'unsupported') {
    return (
      <EmptyState
        icon={<TerminalSquare className="text-faint" />}
        title="该 CLI 暂不支持对话视图"
        description={chat.reason ?? undefined}
        action={
          <Button size="sm" variant="secondary" onClick={onOpenTerminal}>
            查看终端
          </Button>
        }
      />
    )
  }
  if (shouldShowWaitingFallback(chat.capability, chat.items.length, chat.fallbackScreen)) {
    return <ChatFallbackScreen nodeId={nodeId} screen={chat.fallbackScreen} />
  }
  if (chat.capability === 'waiting' && chat.items.length === 0) {
    return (
      <EmptyState
        icon={<MessageSquare className="text-faint" />}
        title="暂无对话记录"
        action={
          <Button size="sm" variant="ghost" onClick={onOpenTerminal}>
            查看终端
          </Button>
        }
      />
    )
  }
  return null
}

const useChatEscapeInterrupt = (
  rootRef: RefObject<HTMLDivElement | null>,
  node: AgentNode,
  interactionPending: boolean
) => {
  const nodeId = node.id
  const isLive = isNodeLiveStatus(node)
  const isRunning = node.status === 'running'
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const shouldInterrupt = shouldInterruptOnEscape(event, {
        isLive,
        isRunning,
        interactionPending,
        focusInChat: target instanceof Node && root.contains(target),
        overlayOpen: hasOpenChatOverlay(document),
      })
      if (!shouldInterrupt) return
      event.preventDefault()
      void api.terminalInput(nodeId, '\u0003').catch(() => undefined)
    }
    root.addEventListener('keydown', onKeyDown)
    return () => root.removeEventListener('keydown', onKeyDown)
  }, [interactionPending, isLive, isRunning, nodeId, rootRef])
}

interface ChatViewProps {
  node: AgentNode
  nodes: AgentNode[]
  preset: CommandPreset | undefined
  interaction: NodeInteractionState | undefined
  projectRootDir: string | null
  starting: boolean
  onStartNode: (node: AgentNode) => void
  onOpenTerminal: () => void
  onSelectNode: (nodeId: string) => void
}

export const ChatView = ({
  node,
  nodes,
  preset,
  interaction,
  projectRootDir,
  starting,
  onStartNode,
  onOpenTerminal,
  onSelectNode,
}: ChatViewProps) => {
  const chat = useChatStore(node.id)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const { scrollRef, hasNewBelow, handleScroll, jumpToBottom } = useChatAutoScroll(node, chat)
  const focusComposer = useCallback(() => textareaRef.current?.focus(), [])
  const editPrompt = useCallback(
    (text: string) => {
      if (getNodeChatState(node.id).draft.trim()) {
        textareaRef.current?.focus()
        return
      }
      setChatDraft(node.id, text)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(text.length, text.length)
      })
    },
    [node.id]
  )
  const turnActive = node.status === 'running' || node.status === 'starting'
  const hasTimeline = chat.items.length > 0 || chat.echoes.length > 0
  const showTimeline =
    (hasTimeline || turnActive) &&
    chat.capability !== 'unsupported' &&
    chat.capability !== 'terminal_fallback'
  const rootRef = useRef<HTMLDivElement | null>(null)
  useChatEscapeInterrupt(rootRef, node, Boolean(interaction))

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 flex-col bg-panel">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={`as-scroll min-h-0 flex-1 overflow-y-auto py-4 select-text ${CHAT_GUTTER_CLASS}`}
      >
        <div className={`${CHAT_COLUMN_CLASS} flex min-h-full flex-col`}>
          {chat.loadingMore && (
            <div className="flex items-center justify-center gap-1.5 py-2 text-[12px] text-faint">
              <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden="true" />
              正在加载更早的记录…
            </div>
          )}
          {chat.loading ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-faint">
              <LoaderCircle size={15} className="motion-safe:animate-spin" aria-hidden="true" />
              正在读取会话记录…
            </div>
          ) : (
            <div className="flex flex-1 flex-col justify-end">
              <ChatCapabilityNotice nodeId={node.id} chat={chat} onOpenTerminal={onOpenTerminal} />
              {showTimeline && (
                <ChatTimeline
                  items={chat.items}
                  segments={chat.segments}
                  echoes={chat.echoes}
                  projectRootDir={projectRootDir}
                  nodes={nodes}
                  turnActive={turnActive}
                  onSelectNode={onSelectNode}
                  onEditPrompt={editPrompt}
                />
              )}
            </div>
          )}
        </div>
      </div>
      {hasNewBelow && (
        <div className="pointer-events-none absolute inset-x-0 bottom-[168px] z-10 flex justify-center">
          <Button
            size="sm"
            variant="secondary"
            className="pointer-events-auto rounded-full shadow-popover"
            onClick={jumpToBottom}
          >
            <ArrowDown />
            有新回复，点击回到底部
          </Button>
        </div>
      )}
      <div className={`shrink-0 pb-4 ${CHAT_GUTTER_CLASS}`}>
        <ChatTakeoverCard
          nodeId={node.id}
          interaction={interaction}
          onOpenTerminal={onOpenTerminal}
          onResolved={focusComposer}
        />
        <ChatComposer
          node={node}
          preset={preset}
          projectRootDir={projectRootDir}
          interactionPending={Boolean(interaction)}
          starting={starting}
          onStartNode={onStartNode}
          textareaRef={textareaRef}
        />
      </div>
    </div>
  )
}
