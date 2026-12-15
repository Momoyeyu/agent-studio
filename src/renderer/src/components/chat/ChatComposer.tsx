import { type RefObject, useState } from 'react'
import { cn } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { removeChatAttachment, setChatDraft, useChatStore } from '../../store-chat.ts'
import { isNodeLiveStatus } from '../../store-events.ts'
import { ChatComposerAttachments } from './ChatComposerAttachments.tsx'
import { ChatComposerEditor } from './ChatComposerEditor.tsx'
import { ComposerStartBanner, ComposerToolbar } from './ChatComposerToolbar.tsx'
import { removeImageRefAndRenumber } from './chat-image-refs.ts'
import { CHAT_COLUMN_CLASS } from './chat-layout.ts'
import { resolveComposerAction } from './composer-action.ts'
import { useChatComposerActions } from './use-chat-composer-actions.ts'

interface ChatComposerProps {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  interactionPending: boolean
  starting: boolean
  onStartNode: (node: AgentNode) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
}

export const ChatComposer = ({
  node,
  preset,
  projectRootDir,
  interactionPending,
  starting,
  onStartNode,
  textareaRef,
}: ChatComposerProps) => {
  const { draft, attachments } = useChatStore(node.id)
  const [sending, setSending] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const isLive = isNodeLiveStatus(node)
  const disabled = !isLive || interactionPending
  const hasContent = Boolean(draft.trim()) || attachments.length > 0
  const action = resolveComposerAction({
    isLive,
    isRunning: node.status === 'running',
    interactionPending,
    sending,
    hasContent,
  })
  const { captureClipboardImage, mentionImage, send } = useChatComposerActions({
    node,
    preset,
    projectRootDir,
    draft,
    attachments,
    disabled,
    sending,
    setSending,
    textareaRef,
  })

  const placeholder = (() => {
    if (interactionPending) return 'Agent 正在等待确认，请在上方终端中按键选择'
    if (!isLive) return '节点未在运行'
    return `发消息给 ${node.name}…（Enter 发送，Shift+Enter 换行）`
  })()
  const canSend = action.kind === 'send' && !action.disabled

  return (
    <div className={CHAT_COLUMN_CLASS}>
      {!isLive && <ComposerStartBanner node={node} starting={starting} onStartNode={onStartNode} />}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend) void send()
        }}
        onDragOver={(event) => {
          event.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragOver(false)
          void captureClipboardImage()
        }}
        className={cn(
          'rounded-[var(--as-radius-lg)] border bg-elevated transition-colors focus-within:border-line-strong',
          dragOver ? 'border-accent' : 'border-line'
        )}
      >
        <ChatComposerAttachments
          attachments={attachments}
          disabled={disabled}
          onMention={mentionImage}
          onRemove={(filePath) => {
            const index = attachments.findIndex((a) => a.filePath === filePath)
            if (index >= 0) setChatDraft(node.id, removeImageRefAndRenumber(draft, index + 1))
            removeChatAttachment(node.id, filePath)
          }}
        />
        <ChatComposerEditor
          draft={draft}
          disabled={!isLive}
          readOnly={interactionPending}
          placeholder={placeholder}
          canSend={canSend}
          attachmentCount={attachments.length}
          textareaRef={textareaRef}
          onDraftChange={(next) => setChatDraft(node.id, next)}
          onPasteImage={() => void captureClipboardImage()}
          onSend={() => void send()}
        />
        <ComposerToolbar
          disabled={disabled}
          action={action}
          nodeId={node.id}
          sending={sending}
          onPasteImage={() => void captureClipboardImage()}
          onSend={() => void send()}
        />
      </form>
    </div>
  )
}
