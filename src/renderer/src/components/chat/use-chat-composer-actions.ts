import type { RefObject } from 'react'
import { useToast } from '@/ui'
import { resolveImagePaste } from '../../../../shared/image-paste.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  addChatAttachment,
  type ChatAttachment,
  clearChatAttachments,
  enqueueChatEcho,
  getNodeChatState,
  setChatDraft,
} from '../../store-chat.ts'
import { insertImageRef, serializeDraftWithImages } from './chat-image-refs.ts'

export const formatAttachmentPath = (
  att: ChatAttachment,
  node: AgentNode,
  preset: CommandPreset | undefined,
  projectRootDir: string | null
): string => {
  const action = resolveImagePaste({
    presetId: node.preset_id,
    basePresetId: preset?.base_preset_id ?? null,
    command: node.startup_command || preset?.command || null,
    platform: api.platform,
    imagePath: att.filePath,
    relativePath: att.relativePath,
    preferFilePath: true,
    preferRelativePath: !projectRootDir || !node.cwd || node.cwd === projectRootDir,
  })
  return action.type === 'paste-text' ? action.text.trim() : (att.relativePath ?? att.filePath)
}

export const useChatComposerActions = ({
  node,
  preset,
  projectRootDir,
  draft,
  attachments,
  disabled,
  sending,
  setSending,
  textareaRef,
}: {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  draft: string
  attachments: ChatAttachment[]
  disabled: boolean
  sending: boolean
  setSending: (next: boolean) => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
}) => {
  const toast = useToast()

  const captureClipboardImage = async () => {
    if (disabled) return
    try {
      const result = await api.readClipboardImage({ taskId: node.task_id })
      if (!result.hasImage || !result.filePath) {
        toast.info('剪贴板中没有图片')
        return
      }
      addChatAttachment(node.id, {
        filePath: result.filePath,
        relativePath: result.relativePath,
        name: result.filePath.split(/[\\/]/).pop() ?? 'image.png',
      })
    } catch {
      toast.error('读取剪贴板图片失败')
    }
  }

  const mentionImage = (index: number) => {
    const el = textareaRef.current
    const start = el?.selectionStart ?? draft.length
    const end = el?.selectionEnd ?? draft.length
    const result = insertImageRef(draft, start, end, index)
    setChatDraft(node.id, result.text)
    requestAnimationFrame(() => {
      if (!el) return
      el.focus()
      el.setSelectionRange(result.caret, result.caret)
    })
  }

  const send = async () => {
    if (disabled || sending) return
    const imagePaths = attachments.map((att) =>
      formatAttachmentPath(att, node, preset, projectRootDir)
    )
    const body = serializeDraftWithImages(draft, imagePaths)
    if (!body) return
    setSending(true)
    if (getNodeChatState(node.id).capability !== 'terminal_fallback') {
      enqueueChatEcho(node.id, body)
    }
    setChatDraft(node.id, '')
    clearChatAttachments(node.id)
    try {
      await api.sendMessage({
        task_id: node.task_id,
        from_node_id: null,
        targets: [node.id],
        body,
        kind: 'user',
        auto_start: true,
      })
    } catch {
      toast.error('消息发送失败，请重试')
      if (!getNodeChatState(node.id).draft) setChatDraft(node.id, draft)
    } finally {
      setSending(false)
    }
  }

  return { captureClipboardImage, mentionImage, send }
}
