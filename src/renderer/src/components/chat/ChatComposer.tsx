import { type RefObject, useState } from 'react'
import { cn } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { removeChatAttachment, setChatDraft, useChatStore } from '../../store-chat.ts'
import { ChatComposerAttachments } from './ChatComposerAttachments.tsx'
import { ChatComposerEditor } from './ChatComposerEditor.tsx'
import { ComposerStartBanner, ComposerToolbar } from './ChatComposerToolbar.tsx'
import { removeImageRefAndRenumber } from './chat-image-refs.ts'
import { CHAT_COLUMN_CLASS } from './chat-layout.ts'
import {
  resolveComposerAction,
  resolveComposerGate,
  resolveComposerPlaceholder,
} from './composer-action.ts'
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
  const sessionIssue = Boolean(node.session_issue)
  const gate = resolveComposerGate({
    status: node.status,
    exitCode: node.exit_code,
    sessionIssue: node.session_issue,
    interactionPending,
  })
  const hasContent = Boolean(draft.trim()) || attachments.length > 0
  const action = resolveComposerAction({
    isLive: gate.canCompose,
    isRunning: gate.isRunning,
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
    disabled: gate.disabled,
    sending,
    setSending,
    textareaRef,
  })

  const placeholder = resolveComposerPlaceholder({
    nodeName: node.name,
    isLive: gate.canCompose,
    interactionPending,
    sessionIssue,
  })
  const canSend = action.primaryAction === 'send'

  return (
    <div className={CHAT_COLUMN_CLASS}>
      {gate.showStartBanner && (
        <ComposerStartBanner node={node} starting={starting} onStartNode={onStartNode} />
      )}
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
          disabled={gate.disabled}
          onMention={mentionImage}
          onRemove={(filePath) => {
            const index = attachments.findIndex((a) => a.filePath === filePath)
            if (index >= 0) setChatDraft(node.id, removeImageRefAndRenumber(draft, index + 1))
            removeChatAttachment(node.id, filePath)
          }}
        />
        <ChatComposerEditor
          draft={draft}
          disabled={!gate.canCompose}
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
          disabled={gate.disabled}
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
