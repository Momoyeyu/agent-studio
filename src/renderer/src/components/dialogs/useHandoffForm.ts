import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatErrorMessage } from '@/ui'
import { stripSessionResumeArgs } from '../../../../shared/handoff-command.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  buildHandoffSubmit,
  getHandoffFormError,
  type HandoffHistoryInput,
  type HandoffSubmitInput,
  hasHandoffHistory,
  resolveHandoffSourceSessionId,
} from '../../handoff-form.ts'
import { useLaunchConfig } from './LaunchConfigFields.tsx'

const useHandoffHistoryProbe = (node: AgentNode) => {
  const baseHistory = useMemo<HandoffHistoryInput>(
    () => ({
      sessionId: node.session_id,
      startupCommand: node.startup_command,
      status: node.status,
      lastActiveAt: node.last_active_at,
      exitCode: node.exit_code,
      unreadCount: node.unread_count,
    }),
    [node]
  )
  const needsTerminalProbe = !hasHandoffHistory(baseHistory)
  const [terminalSnapshot, setTerminalSnapshot] = useState<{
    total_chars: number
    data: string
  } | null>(null)
  const [checkingHistory, setCheckingHistory] = useState(needsTerminalProbe)

  useEffect(() => {
    if (!needsTerminalProbe) return
    let cancelled = false
    api
      .terminalHistory(node.id)
      .then((snapshot) => {
        if (cancelled) return
        setTerminalSnapshot(snapshot)
        setCheckingHistory(false)
      })
      .catch(() => {
        if (!cancelled) setCheckingHistory(false)
      })
    return () => {
      cancelled = true
    }
  }, [needsTerminalProbe, node.id])

  return { baseHistory, terminalSnapshot, checkingHistory }
}

export const useHandoffForm = ({
  node,
  presets,
  onClose,
  onSubmit,
}: {
  node: AgentNode
  presets: CommandPreset[]
  onClose: () => void
  onSubmit: (input: HandoffSubmitInput) => Promise<void>
}) => {
  const fallbackPreset = presets.some((p) => p.id === node.preset_id)
    ? node.preset_id
    : (presets[0]?.id ?? 'claude')
  const config = useLaunchConfig(presets, {
    presetId: fallbackPreset,
    permissionMode: node.mode,
    model: node.model ?? '',
    startupCommand: node.startup_command ?? '',
  })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const { presetId, permissionMode, model, sessionId, startupCommand, usingCustomCommand } = config
  const currentSessionId = resolveHandoffSourceSessionId(node.session_id, node.startup_command)
  const { baseHistory, terminalSnapshot, checkingHistory } = useHandoffHistoryProbe(node)

  const strippedHandoffCmd = useMemo(
    () => (usingCustomCommand ? stripSessionResumeArgs(startupCommand) : null),
    [usingCustomCommand, startupCommand]
  )

  const handoffBoundaryError = useMemo(() => {
    if (checkingHistory) return ''
    return (
      getHandoffFormError({
        history: {
          ...baseHistory,
          terminalTotalChars: terminalSnapshot?.total_chars ?? null,
          terminalData: terminalSnapshot?.data ?? null,
        },
        usingCustomCommand,
        nextSessionId: sessionId.trim() || null,
        nextStartupCommand: startupCommand.trim() || null,
      }) ?? ''
    )
  }, [
    checkingHistory,
    baseHistory,
    terminalSnapshot,
    usingCustomCommand,
    sessionId,
    startupCommand,
  ])

  const submitDisabled = busy || checkingHistory || Boolean(handoffBoundaryError)
  const clearError = useCallback(() => setError(''), [])

  const handlePresetChange = (nextId: string) => {
    setError('')
    if (nextId !== node.preset_id && currentSessionId && sessionId.trim() === currentSessionId) {
      config.setSessionId('')
    }
  }

  const runSubmit = async () => {
    if (submitDisabled) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(
        buildHandoffSubmit({ presetId, model, mode: permissionMode, startupCommand, sessionId })
      )
      onClose()
    } catch (err) {
      setError(formatErrorMessage(err))
      setBusy(false)
    }
  }

  return {
    config,
    error,
    busy,
    submitDisabled,
    handoffBoundaryError,
    strippedHandoffCmd,
    handlePresetChange,
    clearError,
    runSubmit,
  }
}
