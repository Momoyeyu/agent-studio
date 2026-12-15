import { ArrowUp, ImagePlus, LoaderCircle, Play, Square } from 'lucide-react'
import { type RefObject, useRef, useState } from 'react'
import { Button, cn, IconButton, Textarea, useToast } from '@/ui'
import { resolveImagePaste } from '../../../../shared/image-paste.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  addChatAttachment,
  type ChatAttachment,
  clearChatAttachments,
  enqueueChatEcho,
  getNodeChatState,
  removeChatAttachment,
  setChatDraft,
  useChatStore,
} from '../../store-chat.ts'
import { isNodeLiveStatus } from '../../store-events.ts'
import { ClipboardImageThumb } from './ChatTimeline.tsx'
import { CHAT_COLUMN_CLASS } from './chat-layout.ts'
import { type ComposerActionState, resolveComposerAction } from './composer-action.ts'

const formatAttachmentLine = (
  filePath: string,
  relativePath: string | undefined,
  node: AgentNode,
  preset: CommandPreset | undefined,
  projectRootDir: string | null
): string => {
  const action = resolveImagePaste({
    presetId: node.preset_id,
    basePresetId: preset?.base_preset_id ?? null,
    command: node.startup_command || preset?.command || null,
    platform: api.platform,
    imagePath: filePath,
    relativePath,
    preferFilePath: true,
    preferRelativePath: !projectRootDir || !node.cwd || node.cwd === projectRootDir,
  })
  return action.type === 'paste-text' ? action.text.trim() : (relativePath ?? filePath)
}

const ComposerStartBanner = ({
  node,
  starting,
  onStartNode,
}: {
  node: AgentNode
  starting: boolean
  onStartNode: (node: AgentNode) => void
}) => (
  <div className="mb-2 flex items-center justify-between rounded-[var(--as-radius-sm)] border border-line bg-fill-1 px-3 py-2 text-[12.5px] text-muted">
    <span>
      {node.status === 'exited' ? `节点已退出 (code ${node.exit_code ?? 0})` : '节点未在运行'}
    </span>
    <Button size="sm" variant="secondary" loading={starting} onClick={() => onStartNode(node)}>
      <Play />
      启动 Agent
    </Button>
  </div>
)

const renderPrimaryIcon = (action: ComposerActionState, sending: boolean) => {
  if (action.kind === 'interrupt') return <Square fill="currentColor" />
  if (sending) return <LoaderCircle className="motion-safe:animate-spin" />
  return <ArrowUp />
}

const ComposerPrimaryButton = ({
  action,
  nodeId,
  sending,
  onSend,
}: {
  action: ComposerActionState
  nodeId: string
  sending: boolean
  onSend: () => void
}) => {
  const isInterrupt = action.kind === 'interrupt'
  return (
    <IconButton
      size="sm"
      data-testid="composer-primary-action"
      tooltip={action.label}
      aria-label={action.label}
      disabled={action.disabled}
      onClick={() => {
        if (isInterrupt) {
          void api.terminalInput(nodeId, '\u0003').catch(() => undefined)
          return
        }
        onSend()
      }}
      className={cn(
        'h-8 w-8 rounded-full',
        isInterrupt
          ? 'bg-danger-soft text-danger hover:bg-danger/20 hover:text-danger'
          : 'bg-accent text-accent-ink hover:bg-accent-hover hover:text-accent-ink'
      )}
    >
      {renderPrimaryIcon(action, sending)}
    </IconButton>
  )
}

const ComposerToolbar = ({
  disabled,
  action,
  nodeId,
  sending,
  onPasteImage,
  onSend,
}: {
  disabled: boolean
  action: ComposerActionState
  nodeId: string
  sending: boolean
  onPasteImage: () => void
  onSend: () => void
}) => (
  <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
    <div className="flex items-center gap-2">
      <IconButton
        size="sm"
        tooltip="粘贴图片"
        aria-label="粘贴图片"
        disabled={disabled}
        onClick={onPasteImage}
      >
        <ImagePlus />
      </IconButton>
      {action.showRunningDot && (
        <span
          role="status"
          aria-label="正在工作"
          title="正在工作"
          className="h-1.5 w-1.5 rounded-full bg-accent motion-safe:animate-pulse"
        />
      )}
    </div>
    <ComposerPrimaryButton action={action} nodeId={nodeId} sending={sending} onSend={onSend} />
  </div>
)

interface ChatComposerProps {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  interactionPending: boolean
  starting: boolean
  onStartNode: (node: AgentNode) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
}

const ComposerForm = ({
  node,
  draft,
  attachments,
  isLive,
  interactionPending,
  sending,
  dragOver,
  placeholder,
  action,
  textareaRef,
  composingRef,
  onDragChange,
  onPasteImage,
  onSend,
}: {
  node: AgentNode
  draft: string
  attachments: ChatAttachment[]
  isLive: boolean
  interactionPending: boolean
  sending: boolean
  dragOver: boolean
  placeholder: string
  action: ComposerActionState
  textareaRef: RefObject<HTMLTextAreaElement | null>
  composingRef: RefObject<boolean>
  onDragChange: (over: boolean) => void
  onPasteImage: () => void
  onSend: () => void
}) => (
  <form
    onSubmit={(event) => {
      event.preventDefault()
      onSend()
    }}
    onDragOver={(event) => {
      event.preventDefault()
      onDragChange(true)
    }}
    onDragLeave={() => onDragChange(false)}
    onDrop={(event) => {
      event.preventDefault()
      onDragChange(false)
      onPasteImage()
    }}
    className={cn(
      'rounded-[var(--as-radius-lg)] border bg-elevated transition-colors focus-within:border-line-strong',
      dragOver ? 'border-accent' : 'border-line'
    )}
  >
    {attachments.length > 0 && (
      <div className="flex flex-wrap gap-2 px-3 pt-3">
        {attachments.map((att) => (
          <ClipboardImageThumb
            key={att.filePath}
            filePath={att.filePath}
            label={att.relativePath ?? att.name}
            onRemove={() => removeChatAttachment(node.id, att.filePath)}
          />
        ))}
      </div>
    )}
    <Textarea
      ref={textareaRef}
      value={draft}
      disabled={!isLive}
      readOnly={interactionPending}
      rows={3}
      placeholder={placeholder}
      onChange={(event) => setChatDraft(node.id, event.target.value)}
      onCompositionStart={() => {
        composingRef.current = true
      }}
      onCompositionEnd={() => {
        composingRef.current = false
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault()
          if (action.kind === 'send' && !action.disabled) onSend()
        }
      }}
      onPaste={(event) => {
        const hasImage = Array.from(event.clipboardData.items).some((item) =>
          item.type.startsWith('image/')
        )
        if (!hasImage) return
        event.preventDefault()
        onPasteImage()
      }}
      className="as-scroll max-h-[220px] min-h-[76px] resize-none border-0 bg-transparent text-[13.5px] shadow-none focus:ring-0"
    />
    <ComposerToolbar
      disabled={!isLive || interactionPending}
      action={action}
      nodeId={node.id}
      sending={sending}
      onPasteImage={onPasteImage}
      onSend={onSend}
    />
  </form>
)

export const ChatComposer = ({
  node,
  preset,
  projectRootDir,
  interactionPending,
  starting,
  onStartNode,
  textareaRef,
}: ChatComposerProps) => {
  const toast = useToast()
  const { draft, attachments } = useChatStore(node.id)
  const [sending, setSending] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const composingRef = useRef(false)
  const isLive = isNodeLiveStatus(node)
  const disabled = !isLive || interactionPending
  const isRunning = node.status === 'running'
  const hasContent = Boolean(draft.trim()) || attachments.length > 0
  const action = resolveComposerAction({
    isLive,
    isRunning,
    interactionPending,
    sending,
    hasContent,
  })

  const captureClipboardImage = async () => {
    if (disabled) return
    try {
      const result = await api.readClipboardImage({ taskId: node.task_id })
      if (!result.hasImage || !result.filePath) {
        toast.info('剪贴板中没有图片')
        return
      }
      const name = result.filePath.split(/[\\/]/).pop() ?? 'image.png'
      addChatAttachment(node.id, {
        filePath: result.filePath,
        relativePath: result.relativePath,
        name,
      })
    } catch {
      toast.error('读取剪贴板图片失败')
    }
  }

  const handleSend = async () => {
    if (disabled || sending) return
    const text = draft.trim()
    const imageLines = attachments.map((a: ChatAttachment) =>
      formatAttachmentLine(a.filePath, a.relativePath, node, preset, projectRootDir)
    )
    const body = [text, ...imageLines].filter(Boolean).join('\n\n')
    if (!body) return
    setSending(true)
    enqueueChatEcho(node.id, body)
    setChatDraft(node.id, '')
    clearChatAttachments(node.id)
    try {
      await api.sendMessage({
        task_id: node.task_id,
        from_node_id: null,
        targets: [node.id],
        body,
        kind: 'user',
      })
    } catch {
      toast.error('消息发送失败，请重试')
      if (!getNodeChatState(node.id).draft) setChatDraft(node.id, text)
    } finally {
      setSending(false)
    }
  }

  const placeholder = (() => {
    if (interactionPending) return 'Agent 正在等待确认，请在上方终端中按键选择'
    if (!isLive) return '节点未在运行'
    return `发消息给 ${node.name}…（Enter 发送，Shift+Enter 换行）`
  })()

  return (
    <div className={CHAT_COLUMN_CLASS}>
      {!isLive && <ComposerStartBanner node={node} starting={starting} onStartNode={onStartNode} />}
      <ComposerForm
        node={node}
        draft={draft}
        attachments={attachments}
        isLive={isLive}
        interactionPending={interactionPending}
        sending={sending}
        dragOver={dragOver}
        placeholder={placeholder}
        action={action}
        textareaRef={textareaRef}
        composingRef={composingRef}
        onDragChange={setDragOver}
        onPasteImage={() => void captureClipboardImage()}
        onSend={() => void handleSend()}
      />
    </div>
  )
}
