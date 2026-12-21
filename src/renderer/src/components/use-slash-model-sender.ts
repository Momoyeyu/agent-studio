import { useEffect, useRef, useState } from 'react'
import { formatErrorMessage, useToast } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import { api } from '../api.ts'
import {
  resolveSessionModelSendGuard,
  supportsSessionModelSlashCommand,
} from '../node-settings-form.ts'

interface ModelCommand {
  modelId: string
  status: 'sending' | 'waiting' | 'settled'
}

const resolveSlashModelFeedback = (command: ModelCommand | null, sessionModel: string | null) => {
  if (!command || command.status === 'sending') return null
  if (sessionModel === command.modelId) return `会话已切换到 ${command.modelId}`
  if (command.status === 'waiting') return '已在终端发送切换指令，等待会话确认…'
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
  const sendingRef = useRef(false)
  const [command, setCommand] = useState<ModelCommand | null>(null)
  const supported = supportsSessionModelSlashCommand(node, preset ?? undefined, presets)
  const guard = resolveSessionModelSendGuard({ status: node.status, interaction, supported })

  useEffect(() => {
    if (command?.status !== 'waiting') return
    const timer = window.setTimeout(() => {
      setCommand((current) => (current === command ? { ...command, status: 'settled' } : current))
    }, 10_000)
    return () => window.clearTimeout(timer)
  }, [command])

  const sendSlash = async (modelId: string) => {
    if (!guard.enabled || sendingRef.current || !modelId) return
    sendingRef.current = true
    setCommand({ modelId, status: 'sending' })
    try {
      await api.sendModelCommand(node.task_id, node.id, modelId)
      setCommand({ modelId, status: 'waiting' })
    } catch (err) {
      setCommand(null)
      toast.error(formatErrorMessage(err))
    } finally {
      sendingRef.current = false
    }
  }

  return {
    guard,
    sending: command?.status === 'sending',
    sentModel: command?.modelId ?? null,
    feedback: resolveSlashModelFeedback(command, sessionModel),
    sendSlash,
  }
}
