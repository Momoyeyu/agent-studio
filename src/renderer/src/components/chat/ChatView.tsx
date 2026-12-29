import { ArrowDown, LoaderCircle, MessageSquare, TerminalSquare } from 'lucide-react'
import { type RefObject, useCallback, useEffect, useMemo, useRef } from 'react'
import { Button, EmptyState } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { clearReadSurface } from '../../read-state.ts'
import {
  acquireChatSubscription,
  getChatDraftSnapshot,
  loadEarlierChat,
  releaseChatSubscription,
  setChatDraft,
  useChatStore,
} from '../../store-chat.ts'
import { isNodeLiveStatus } from '../../store-events.ts'
import type { ClipboardPreviewScope } from '../../task-storage-path.ts'
import { canFocusWorkspaceElement } from '../../view-focus.ts'
import { isImeComposingKey } from '../ime-guard.ts'
import { ChatComposer } from './ChatComposer.tsx'
import { ChatFallbackScreen } from './ChatFallbackScreen.tsx'
import { ChatTakeoverCard } from './ChatTakeoverCard.tsx'
import { ChatTimeline } from './ChatTimeline.tsx'
import { CHAT_BRAND_PROFILES, type ChatBrandFamily, resolveChatBrandProfile } from './chat-brand.ts'
import { shouldShowWaitingFallback } from './chat-fallback-screen.ts'
import { CHAT_COLUMN_CLASS, CHAT_GUTTER_CLASS } from './chat-layout.ts'
import type { ChatNodeLookup } from './chat-node-messages.ts'
import { hasOpenChatOverlay, shouldInterruptOnEscape } from './composer-action.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { useChatStickToBottom } from './use-chat-stick-to-bottom.ts'

type NodeChatState = ReturnType<typeof useChatStore>

const useChatSubscriptionLifecycle = (nodeId: string) => {
  useEffect(() => {
    acquireChatSubscription(nodeId)
    return () => {
      clearReadSurface(nodeId, 'chat')
      releaseChatSubscription(nodeId)
    }
  }, [nodeId])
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
  const taskId = node.task_id
  const isLive = isNodeLiveStatus(node)
  const isRunning = node.status === 'running'
  const lastCompositionEndAtRef = useRef<number | null>(null)
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onCompositionEnd = () => {
      lastCompositionEndAtRef.current = Date.now()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const shouldInterrupt = shouldInterruptOnEscape(event, {
        isLive,
        isRunning,
        interactionPending,
        focusInChat: target instanceof Node && root.contains(target),
        overlayOpen: hasOpenChatOverlay(document),
        compositionEndedRecently: isImeComposingKey(event, {
          lastCompositionEndAt: lastCompositionEndAtRef.current,
        }),
      })
      if (!shouldInterrupt) return
      event.preventDefault()
      void api.interruptNode(taskId, nodeId).catch(() => undefined)
    }
    root.addEventListener('compositionend', onCompositionEnd, true)
    root.addEventListener('keydown', onKeyDown)
    return () => {
      root.removeEventListener('compositionend', onCompositionEnd, true)
      root.removeEventListener('keydown', onKeyDown)
    }
  }, [interactionPending, isLive, isRunning, nodeId, rootRef, taskId])
}

const ChatTranscriptBody = ({
  requestEarlier,
  nodeId,
  chat,
  nodes,
  brandFamily,
  clipboardScope,
  turnActive,
  onOpenTerminal,
  onSelectNode,
  onEditPrompt,
}: {
  nodeId: string
  chat: NodeChatState
  requestEarlier: () => void
  nodes: readonly ChatNodeLookup[]
  brandFamily: ChatBrandFamily
  clipboardScope: ClipboardPreviewScope
  turnActive: boolean
  onOpenTerminal: () => void
  onSelectNode: (nodeId: string) => void
  onEditPrompt: (text: string) => void
}) => {
  const hasTimeline = chat.items.length > 0 || chat.echoes.length > 0
  const showTimeline =
    (hasTimeline || turnActive) &&
    chat.capability !== 'unsupported' &&
    chat.capability !== 'terminal_fallback'
  if (!chat.loading && !showTimeline && chat.capability === 'jsonl' && !chat.hasMore) {
    return (
      <EmptyState
        icon={<MessageSquare aria-hidden="true" />}
        title={CHAT_BRAND_PROFILES[brandFamily].emptyTitle}
        description="在下方输入消息，或切换到终端查看会话。"
      />
    )
  }
  return (
    <div className={`${CHAT_COLUMN_CLASS} as-reading-column min-h-full`}>
      {chat.hasMore && !chat.loading && (
        <div className="flex shrink-0 justify-center pb-2">
          <Button
            size="sm"
            variant="ghost"
            loading={chat.loadingMore}
            onClick={requestEarlier}
            className="text-[12px]"
          >
            {chat.loadingMore ? '正在加载更早的消息…' : '加载更早的消息'}
          </Button>
        </div>
      )}
      {chat.loading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-faint">
          <LoaderCircle size={15} className="motion-safe:animate-spin" aria-hidden="true" />
          正在读取会话记录…
        </div>
      ) : (
        <div className="mt-auto flex flex-col">
          <ChatCapabilityNotice nodeId={nodeId} chat={chat} onOpenTerminal={onOpenTerminal} />
          {showTimeline && (
            <ChatTimeline
              nodeId={nodeId}
              items={chat.items}
              segments={chat.segments}
              echoes={chat.echoes}
              clipboardScope={clipboardScope}
              nodes={nodes}
              cliFamily={brandFamily}
              turnActive={turnActive}
              onSelectNode={onSelectNode}
              onEditPrompt={onEditPrompt}
            />
          )}
        </div>
      )}
    </div>
  )
}

interface ChatViewProps {
  node: AgentNode
  nodes: AgentNode[]
  preset: CommandPreset | undefined
  interaction: NodeInteractionState | undefined
  projectRootDir: string | null
  taskStorageDir?: string | null
  onOpenTerminal: () => void
  onSelectNode: (nodeId: string) => void
}

const useEditPrompt = (nodeId: string, composerRef: RefObject<ComposerEditorHandle | null>) =>
  useCallback(
    (text: string) => {
      const draft = getChatDraftSnapshot(nodeId)
      if (draft.text || draft.attachments.length) {
        composerRef.current?.focus()
        return
      }
      setChatDraft(nodeId, text)
      requestAnimationFrame(() => {
        composerRef.current?.focus()
        composerRef.current?.moveCaretToEnd()
      })
    },
    [nodeId, composerRef]
  )

const useChatNodeLookups = (nodes: readonly AgentNode[]): readonly ChatNodeLookup[] => {
  const previous = useRef<ChatNodeLookup[]>([])
  return useMemo(() => {
    const lookups = previous.current
    if (
      nodes.length === lookups.length &&
      nodes.every((node, index) => {
        const peer = lookups[index]
        return peer?.id === node.id && peer.name === node.name && peer.emoji === node.emoji
      })
    )
      return lookups
    previous.current = nodes.map(({ id, name, emoji }) => ({ id, name, emoji }))
    return previous.current
  }, [nodes])
}

const ChatJumpButton = ({
  scrollRef,
  jumpToLatest,
}: Pick<ReturnType<typeof useChatStickToBottom>, 'scrollRef' | 'jumpToLatest'>) => (
  <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
    <Button
      size="sm"
      variant="secondary"
      aria-label="有新回复，回到底部"
      className="pointer-events-auto rounded-full shadow-popover"
      onClick={(event) => {
        if (event.detail === 0) scrollRef.current?.focus({ preventScroll: true })
        jumpToLatest()
      }}
    >
      <ArrowDown />
      有新回复
    </Button>
  </div>
)

export const ChatView = ({
  node,
  nodes,
  preset,
  interaction,
  projectRootDir,
  taskStorageDir,
  onOpenTerminal,
  onSelectNode,
}: ChatViewProps) => {
  const nodeId = node.id
  const clipboardScope = useMemo(
    () => ({
      taskId: node.task_id,
      storageDir: taskStorageDir ?? null,
      legacyRoot: projectRootDir,
    }),
    [node.task_id, taskStorageDir, projectRootDir]
  )
  const chat = useChatStore(nodeId)
  const chatNodes = useChatNodeLookups(nodes)
  const composerRef = useRef<ComposerEditorHandle | null>(null)
  const turnActive = node.status === 'running' || node.status === 'starting'
  useChatSubscriptionLifecycle(nodeId)
  const handleLoadEarlier = useCallback(() => {
    void loadEarlierChat(nodeId)
  }, [nodeId])
  const { scrollRef, showJump, jumpToLatest, requestEarlier, scrollerProps } = useChatStickToBottom(
    {
      nodeId,
      items: chat.items,
      echoes: chat.echoes,
      fallbackScreen: chat.fallbackScreen,
      readable: !chat.loading && (chat.items.length > 0 || Boolean(chat.fallbackScreen)),
      loading: chat.loading,
      turnActive,
      hasMore: chat.hasMore,
      loadingMore: chat.loadingMore,
      onLoadEarlier: handleLoadEarlier,
    }
  )
  const focusComposer = useCallback(() => {
    const handle = composerRef.current
    if (canFocusWorkspaceElement(handle?.getElement() ?? null)) handle?.focus()
  }, [])
  const editPrompt = useEditPrompt(nodeId, composerRef)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useChatEscapeInterrupt(rootRef, node, Boolean(interaction))
  const brandFamily = useMemo(
    () =>
      resolveChatBrandProfile({
        startupCommand: node.startup_command,
        basePresetId: preset?.base_preset_id ?? null,
        presetId: node.preset_id,
        segments: chat.segments,
      }).family,
    [node.startup_command, node.preset_id, preset?.base_preset_id, chat.segments]
  )

  return (
    <div
      ref={rootRef}
      data-chat-brand={brandFamily}
      className="@container/chat relative flex h-full min-h-0 flex-col bg-page"
    >
      <div className="relative min-h-0 flex-1">
        <section
          ref={scrollRef}
          aria-label="对话记录"
          {...scrollerProps}
          className={`as-scroll h-full overflow-y-auto py-4 select-text [overflow-anchor:none] focus:outline-none ${CHAT_GUTTER_CLASS}`}
        >
          <ChatTranscriptBody
            requestEarlier={requestEarlier}
            nodeId={nodeId}
            chat={chat}
            nodes={chatNodes}
            brandFamily={brandFamily}
            clipboardScope={clipboardScope}
            turnActive={turnActive}
            onOpenTerminal={onOpenTerminal}
            onSelectNode={onSelectNode}
            onEditPrompt={editPrompt}
          />
        </section>
        {showJump && <ChatJumpButton scrollRef={scrollRef} jumpToLatest={jumpToLatest} />}
      </div>
      <div className={`shrink-0 pb-4 @[760px]/chat:pb-6 ${CHAT_GUTTER_CLASS}`}>
        <ChatTakeoverCard
          key={node.id}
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
          composerRef={composerRef}
        />
      </div>
    </div>
  )
}
