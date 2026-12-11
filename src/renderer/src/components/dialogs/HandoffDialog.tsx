import { ArrowLeftRight } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { Button, ErrorAlert, formatErrorMessage, Modal } from '@/ui'
import { stripSessionResumeArgs } from '../../../../shared/handoff-command.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  buildSwitchHandoffSubmit,
  getSwitchHandoffError,
  hasSwitchHandoffHistory,
  resolveSwitchSourceSessionId,
  type SwitchHandoffHistoryInput,
  type SwitchHandoffSubmitInput,
} from '../../switch-handoff.ts'
import { CliIcon } from '../icons.tsx'
import { NodeConfigBadges } from '../NodeConfigBadges.tsx'
import { LaunchConfigFields, useLaunchConfig } from './LaunchConfigFields.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

export const HandoffDialog = ({
  node,
  presets,
  onClose,
  onSubmit,
}: {
  node: AgentNode
  presets: CommandPreset[]
  onClose: () => void
  onSubmit: (input: SwitchHandoffSubmitInput) => Promise<void>
}) => {
  const formId = useId()
  const startupCmdId = useId()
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
  const currentSessionId = resolveSwitchSourceSessionId(node.session_id, node.startup_command)
  const targetSessionId = sessionId.trim() || null
  const targetStartupCmd = startupCommand.trim() || null

  const baseHistory = useMemo<SwitchHandoffHistoryInput>(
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
  const needsTerminalProbe = !hasSwitchHandoffHistory(baseHistory)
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
      .then((terminalSnapshot) => {
        if (cancelled) return
        setTerminalSnapshot(terminalSnapshot)
        setCheckingHistory(false)
      })
      .catch(() => {
        if (!cancelled) setCheckingHistory(false)
      })
    return () => {
      cancelled = true
    }
  }, [needsTerminalProbe, node.id])

  const strippedHandoffCmd = useMemo(
    () => (usingCustomCommand ? stripSessionResumeArgs(startupCommand) : null),
    [usingCustomCommand, startupCommand]
  )

  const handoffBoundaryError = useMemo(() => {
    if (checkingHistory) return ''
    return (
      getSwitchHandoffError({
        history: {
          ...baseHistory,
          terminalTotalChars: terminalSnapshot?.total_chars ?? null,
          terminalData: terminalSnapshot?.data ?? null,
        },
        usingCustomCommand,
        nextSessionId: targetSessionId,
        nextStartupCommand: targetStartupCmd,
      }) ?? ''
    )
  }, [
    checkingHistory,
    baseHistory,
    terminalSnapshot,
    usingCustomCommand,
    targetSessionId,
    targetStartupCmd,
  ])

  const submitDisabled = busy || checkingHistory || Boolean(handoffBoundaryError)

  const runSubmit = async () => {
    if (submitDisabled) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(
        buildSwitchHandoffSubmit({
          presetId,
          model,
          mode: permissionMode,
          startupCommand,
          sessionId,
        })
      )
      onClose()
    } catch (err) {
      setError(formatErrorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && !busy && onClose()}
      title={`接力 · ${node.name}`}
      description="继承当前节点上下文，开启新会话或换用其他 CLI 继续。"
      width="max-w-[560px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={submitDisabled}>
            <ArrowLeftRight />
            开始接力
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault()
          void runSubmit()
        }}
        className="space-y-4"
      >
        <div className="flex flex-wrap items-center gap-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[12.5px] text-muted">
          <span className="text-faint select-none">当前</span>
          <CliIcon
            presetId={node.preset_id}
            presets={presets}
            startupCommand={node.startup_command}
            size={16}
          />
          <NodeConfigBadges node={node} presets={presets} surface="fill-2" />
        </div>

        <LaunchConfigFields
          presets={presets}
          config={config}
          className="space-y-3.5"
          cliLabel="目标 CLI"
          sessionLabel="目标 Session ID"
          sessionPlaceholder="留空开启全新会话"
          sessionHint="Session ID 留空将开启全新会话并继承当前上下文；填写其他 Session ID 则切换到该会话"
          onPresetChange={(nextId) => {
            setError('')
            if (
              nextId !== node.preset_id &&
              currentSessionId &&
              sessionId.trim() === currentSessionId
            ) {
              config.setSessionId('')
            }
          }}
          onSessionIdChange={() => setError('')}
        />

        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={startupCommand}
          onChange={(v) => {
            config.setStartupCommand(v)
            setError('')
          }}
        />
        {strippedHandoffCmd?.stripped && (
          <div className="-mt-2 space-y-1 px-1 text-[12px] text-muted">
            <p>接力启动时将自动移除会话恢复参数，以全新会话启动</p>
            {strippedHandoffCmd.command && (
              <p className="break-all font-mono text-[11.5px] text-faint">
                实际执行：{strippedHandoffCmd.command}
              </p>
            )}
          </div>
        )}

        <ErrorAlert message={handoffBoundaryError || error} />
      </form>
    </Modal>
  )
}
