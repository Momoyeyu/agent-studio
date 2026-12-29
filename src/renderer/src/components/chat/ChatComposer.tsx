import { memo, type RefObject, useState } from 'react'
import { Button, useToast } from '@/ui'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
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
import { ComposerPtyDraftNotice } from './ComposerPtyDraftNotice.tsx'
import { CHAT_COLUMN_CLASS } from './chat-layout.ts'
import {
  resolveComposerAction,
  resolveComposerGate,
  resolveComposerPlaceholder,
} from './composer-action.ts'
import { hasSendableDraft } from './composer-doc.ts'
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
      className="mb-2 flex flex-wrap items-center gap-2 rounded-as-sm border border-line bg-fill-1 p-2 text-[12px]"
    >
      <div className="min-w-[132px] flex-1 select-text">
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
  const nodeId = node.id
  const [blockedNodeId, setBlockedNodeId] = useState<string | null>(null)
  const [lastNodeId, setLastNodeId] = useState(nodeId)
  if (lastNodeId !== nodeId) {
    setLastNodeId(nodeId)
    setBlockedNodeId(null)
  }
  const ptyDraftBlocked = blockedNodeId === nodeId
  const handlePtyDraftBlocked = (blocked: boolean) => {
    setBlockedNodeId(blocked ? nodeId : null)
  }
  const sessionIssue = Boolean(node.session_issue)
  const gate = resolveComposerGate({
    status: node.status,
    sessionIssue: node.session_issue,
    interactionPending,
  })
  const hasContent = hasSendableDraft(draft, attachments.length)
  const action = resolveComposerAction({
    isLive: gate.canCompose,
    isRunning: gate.isRunning,
    interactionPending,
    sending: false,
    hasContent,
    preset,
    resolvedBrand: node.resolved_brand,
    platform: api.platform,
  })
  const { captureClipboardImage, mentionImage, send, sendNow } = useChatComposerActions({
    node,
    preset,
    projectRootDir,
    disabled: gate.disabled,
    composerRef,
    onPtyDraftBlocked: handlePtyDraftBlocked,
  })

  const placeholder = resolveComposerPlaceholder({
    nodeName: node.name,
    isLive: gate.canCompose,
    interactionPending,
    sessionIssue,
  })
  const canSend = action.primaryAction === 'send'
  // Provisional speech is not in the draft yet; gate every send path so it is never dropped, and
  // say why instead of letting Enter or the Send button look broken.
  const notifyVoiceBlocked = () => toast.info('语音转写中，完成后再发送')
  const guardedSend = (dispatch: () => Promise<void>) => {
    if (composerRef?.current?.hasVoicePartial()) {
      notifyVoiceBlocked()
      return
    }
    void dispatch()
  }
  const handleSend = () => guardedSend(send)
  const handleSendNow = () => guardedSend(sendNow)

  return (
    <div className={CHAT_COLUMN_CLASS}>
      <FailedChatDrafts
        nodeId={node.id}
        drafts={failedDrafts}
        canRestore={!gate.disabled && !draft && attachments.length === 0}
      />
      {ptyDraftBlocked ? <ComposerPtyDraftNotice onDismiss={() => setBlockedNodeId(null)} /> : null}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend) handleSend()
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
        className="@container/composer relative rounded-as-xl border border-line-strong bg-paper shadow-composer transition-colors focus-within:border-accent/70 focus-within:ring-[3px] focus-within:ring-accent-soft"
      >
        <ChatComposerAttachments
          attachments={attachments}
          disabled={gate.disabled}
          onMention={mentionImage}
          onRemove={(filePath) => removeChatAttachment(node.id, filePath)}
        />
        <ChatComposerEditor
          node={node}
          draft={draft}
          attachments={attachments}
          disabled={!gate.canCompose}
          readOnly={interactionPending}
          placeholder={placeholder}
          canSend={canSend}
          canSendNow={action.sendNow.visible}
          composerRef={composerRef}
          onDraftChange={(next) => setChatDraft(node.id, next)}
          onPasteImage={() => void captureClipboardImage()}
          onSend={handleSend}
          onSendNow={handleSendNow}
          onVoiceBlocked={notifyVoiceBlocked}
        />
        <ComposerToolbar
          disabled={gate.disabled}
          action={action}
          taskId={node.task_id}
          nodeId={node.id}
          composerRef={composerRef}
          onPasteImage={() => void captureClipboardImage()}
          onSend={handleSend}
          onSendNow={handleSendNow}
        />
      </form>
    </div>
  )
})
