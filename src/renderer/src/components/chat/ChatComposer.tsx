import { memo, type RefObject } from 'react'
import { Button, useToast } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import {
  discardFailedChatDraft,
  removeChatAttachment,
  restoreFailedChatDraft,
  setChatDraft,
  useChatComposerState,
} from '../../store-chat.ts'
import { ChatComposerAttachments } from './ChatComposerAttachments.tsx'
import { ChatComposerEditor } from './ChatComposerEditor.tsx'
import { ComposerToolbar } from './ChatComposerToolbar.tsx'
import { CHAT_COLUMN_CLASS } from './chat-layout.ts'
import {
  resolveComposerAction,
  resolveComposerGate,
  resolveComposerPlaceholder,
} from './composer-action.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { useChatComposerActions } from './use-chat-composer-actions.ts'

interface ChatComposerProps {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  interactionPending: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
}

const FailedChatDrafts = ({
  nodeId,
  drafts,
  canRestore,
}: {
  nodeId: string
  drafts: ReturnType<typeof useChatComposerState>['failedDrafts']
  canRestore: boolean
}) =>
  drafts.map(({ id, draft, message }) => (
    <div
      key={id}
      className="mb-2 flex items-center gap-2 rounded-as-sm border border-line bg-fill-1 p-2 text-[12px]"
    >
      <div className="min-w-0 flex-1 select-text">
        <div className="text-warning">{message}</div>
        <div className="truncate text-muted">
          {draft.text.trim() || draft.attachments.map((attachment) => attachment.name).join('、')}
        </div>
      </div>
      <Button
        size="sm"
        variant="secondary"
        disabled={!canRestore}
        title={canRestore ? undefined : '请先清空或发送当前草稿'}
        onClick={() => restoreFailedChatDraft(nodeId, id)}
      >
        恢复草稿
      </Button>
      <Button size="sm" variant="ghost" onClick={() => discardFailedChatDraft(nodeId, id)}>
        舍弃
      </Button>
    </div>
  ))

export const ChatComposer = memo(function ChatComposer({
  node,
  preset,
  projectRootDir,
  interactionPending,
  composerRef,
}: ChatComposerProps) {
  const {
    draft: { text: draft, attachments },
    failedDrafts,
  } = useChatComposerState(node.id)
  const toast = useToast()
  const sessionIssue = Boolean(node.session_issue)
  const gate = resolveComposerGate({
    status: node.status,
    sessionIssue: node.session_issue,
    interactionPending,
  })
  const hasContent = Boolean(draft.trim()) || attachments.length > 0
  const action = resolveComposerAction({
    isLive: gate.canCompose,
    isRunning: gate.isRunning,
    interactionPending,
    sending: false,
    hasContent,
  })
  const { captureClipboardImage, mentionImage, send } = useChatComposerActions({
    node,
    preset,
    projectRootDir,
    disabled: gate.disabled,
    composerRef,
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
      <FailedChatDrafts
        nodeId={node.id}
        drafts={failedDrafts}
        canRestore={!gate.disabled && !draft && attachments.length === 0}
      />
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend) void send()
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.files.length)
            return
          event.preventDefault()
          toast.info('暂不支持拖入文件，可使用粘贴图片')
        }}
        className="rounded-[var(--as-radius-lg)] border border-line bg-elevated transition-colors focus-within:border-line-strong"
      >
        <ChatComposerAttachments
          attachments={attachments}
          disabled={gate.disabled}
          onMention={mentionImage}
          onRemove={(filePath) => removeChatAttachment(node.id, filePath)}
        />
        <ChatComposerEditor
          nodeId={node.id}
          taskId={node.task_id}
          draft={draft}
          attachments={attachments}
          disabled={!gate.canCompose}
          readOnly={interactionPending}
          placeholder={placeholder}
          canSend={canSend}
          composerRef={composerRef}
          onDraftChange={(next) => setChatDraft(node.id, next)}
          onPasteImage={() => void captureClipboardImage()}
          onSend={() => void send()}
        />
        <ComposerToolbar
          disabled={gate.disabled}
          action={action}
          taskId={node.task_id}
          nodeId={node.id}
          onPasteImage={() => void captureClipboardImage()}
          onSend={() => void send()}
        />
      </form>
    </div>
  )
})
