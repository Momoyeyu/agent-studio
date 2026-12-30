import type { RefObject } from 'react'
import { useToast } from '@/ui'
import { resolveImagePaste } from '../../../../shared/image-paste.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { getChatNodeIdentity } from '../../chat-store-state.ts'
import { addChatAttachment, type ChatAttachment, getChatAttachments } from '../../store-chat.ts'
import type { ComposerEditorHandle } from './composer-handle.ts'
import { submitChatDraft } from './composer-send.ts'
import { isVoiceSessionActive } from './use-voice-input.ts'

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
    preferRelativePath: Boolean(projectRootDir && node.cwd?.replace(/\\/g, '/') === projectRootDir),
  })
  return action.type === 'paste-text' ? action.text.trim() : att.filePath
}

export const useChatComposerActions = ({
  node,
  preset,
  projectRootDir,
  disabled,
  composerRef,
  onPtyDraftBlocked,
}: {
  node: AgentNode
  preset: CommandPreset | undefined
  projectRootDir: string | null
  disabled: boolean
  composerRef: RefObject<ComposerEditorHandle | null>
  onPtyDraftBlocked?: (blocked: boolean) => void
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
    const attachment = getChatAttachments(node.id)[index - 1]
    if (!attachment) return
    composerRef.current?.insertReference({
      kind: 'image',
      attachmentId: attachment.filePath,
      index,
    })
  }

  const notifyVoiceBlocked = () =>
    toast.info('语音转写中，完成后再发送', { replaceKey: 'voice-partial' })

  const submit = async (sendNow: boolean): Promise<void> => {
    if (disabled) return
    // Form clicks and shortcuts must never send a draft missing in-flight dictation. Gate on the
    // live voice phase (covers `starting`/`transcribing`/`polishing` with no span yet) and on a
    // still-mounted span (covers IME-deferred commits after the controller already returned to idle).
    if (isVoiceSessionActive(node.id) || composerRef.current?.hasVoicePartial()) {
      notifyVoiceBlocked()
      return
    }
    const attachments = getChatAttachments(node.id)
    const attachmentIds = attachments.map((att) => att.filePath)
    const imagePaths = attachments.map((att) =>
      formatAttachmentPath(att, node, preset, projectRootDir)
    )
    await submitChatDraft({
      taskId: node.task_id,
      nodeId: node.id,
      attachmentIds,
      imagePaths,
      sendMessage: (input) => api.sendMessage({ ...input }),
      sendNow,
      onError: toast.error,
      onQueued: toast.info,
      onSendNowOutcome: toast.info,
      onPtyDraftBlocked,
    })
  }

  const send = (): Promise<void> => submit(false)
  const sendNow = (): Promise<void> => submit(true)

  return { captureClipboardImage, mentionImage, send, sendNow, notifyVoiceBlocked }
}
