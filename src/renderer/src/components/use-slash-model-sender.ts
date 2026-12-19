import { useEffect, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  buildSlashModelInput,
  resolvePresetPasteStyle,
  resolveSessionModelSendGuard,
  supportsSessionModelSlashCommand,
} from '../node-settings-form.ts'

const resolveSlashModelFeedback = (
  sendStatus: 'idle' | 'waiting' | 'settled',
  sentModel: string | null,
  sessionModel: string | null
) => {
  if (sendStatus === 'idle' || !sentModel) return null
  if (sessionModel === sentModel) return `会话已切换到 ${sentModel}`
  if (sendStatus === 'waiting') return '已在终端发送切换指令，等待会话确认…'
  return '已发送 /model，可在终端查看是否生效'
}

export const useSlashModelSender = (
  node: AgentNode,
  preset: CommandPreset | null | undefined,
  presets: CommandPreset[],
  interaction: NodeInteractionState | null | undefined,
  sessionModel: string | null
) => {
  const toast = useToast()
  const [sending, setSending] = useState(false)
  const [sentModel, setSentModel] = useState<string | null>(null)
  const [sendStatus, setSendStatus] = useState<'idle' | 'waiting' | 'settled'>('idle')
  const supported = supportsSessionModelSlashCommand(node, preset ?? undefined, presets)
  const guard = resolveSessionModelSendGuard({ status: node.status, interaction, supported })

  useEffect(() => {
    if (sendStatus !== 'waiting') return
    const timer = window.setTimeout(() => setSendStatus('settled'), 10_000)
    return () => window.clearTimeout(timer)
  }, [sendStatus])

  const sendSlash = async (modelId: string) => {
    if (!guard.enabled || sending) return
    const payload = buildSlashModelInput(
      modelId,
      resolvePresetPasteStyle(node, preset ?? undefined, presets)
    )
    if (!payload) return
    setSending(true)
    setSentModel(modelId)
    try {
      await api.terminalInput(node.id, payload.text)
      await new Promise((resolve) => window.setTimeout(resolve, 60))
      await api.terminalInput(node.id, payload.submit)
      setSendStatus('waiting')
    } catch (err) {
      toast.error(formatErrorMessage(err))
    } finally {
      setSending(false)
    }
  }

  const feedback = resolveSlashModelFeedback(sendStatus, sentModel, sessionModel)
  return { guard, sending, sentModel, feedback, sendSlash }
}
