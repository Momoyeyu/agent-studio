import type { RefObject } from 'react'
import { useToast } from '@/ui'
import { resolveImagePaste } from '../../../../shared/image-paste.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { getChatNodeIdentity } from '../../chat-store-state.ts'
import {
  addChatAttachment,
  type ChatAttachment,
  getChatAttachments,
  setChatDraft,
} from '../../store-chat.ts'
import { insertImageRef } from './chat-image-refs.ts'
import { submitChatDraft } from './composer-send.ts'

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
  disabled,
  textareaRef,
}: {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  draft: string
  disabled: boolean
  textareaRef: RefObject<HTMLTextAreaElement | null>
}) => {
  const toast = useToast()

  const captureClipboardImage = async () => {
    if (disabled) return
    const nodeIdentity = getChatNodeIdentity(node.id)
    try {
      const result = await api.readClipboardImage({ taskId: node.task_id })
      if (!result.hasImage || !result.filePath) {
        toast.info('剪贴板中没有图片')
        return
      }
      if (getChatNodeIdentity(node.id) !== nodeIdentity) {
        void api.releaseClipboardImage({ filePath: result.filePath }).catch(() => undefined)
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

  const send = async (): Promise<void> => {
    if (disabled) return
    const imagePaths = getChatAttachments(node.id).map((att) =>
      formatAttachmentPath(att, node, preset, projectRootDir)
    )
    await submitChatDraft({
      taskId: node.task_id,
      nodeId: node.id,
      imagePaths,
      sendMessage: (input) => api.sendMessage({ ...input }),
      onError: toast.error,
      onQueued: toast.info,
    })
  }

  return { captureClipboardImage, mentionImage, send }
}
