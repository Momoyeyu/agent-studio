import { Terminal } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../../shared/types.ts'
import { useNativeCommandSender } from '../../hooks/useNativeCommands.ts'
import { resolvePresetBrand } from '../../native-controls-view.ts'
import { resolveSwarmSessionGuard, type SwarmSessionGuard } from '../../node-settings-form.ts'
import { NativeCommandResultCard } from '../native/NativeCommandResult.tsx'
import type { LaunchConfig } from './LaunchConfigFields.tsx'

/** Wires the node's live status and the dialog's Swarm draft into `SwarmSessionNotice`. */
export const NodeSettingsSwarmNotice = ({
  node,
  presets,
  config,
  swarmChange,
  interaction,
  onOpenTerminal,
}: {
  node: AgentNode
  presets: CommandPreset[]
  config: LaunchConfig
  swarmChange: boolean | null | undefined
  interaction?: NodeInteractionState
  onOpenTerminal: () => void
}) => (
  <SwarmSessionNotice
    node={node}
    brand={config.brand}
    guard={resolveSwarmSessionGuard({
      brand: config.brand,
      swarmChanged: swarmChange !== undefined,
      target: swarmChange ?? null,
      hasSession: Boolean(node.session_id),
      brandChanged:
        config.brand !==
        resolvePresetBrand(presets, node.preset_id, {
          segmentBasePresetId: node.resolved_brand,
          startupCommand: node.startup_command,
        }),
      usingCustomCommand: config.usingCustomCommand,
      status: node.status,
      interaction,
    })}
    onOpenTerminal={onOpenTerminal}
  />
)

/**
 * Shown when Swarm is edited on a node that already has a session: restarting resumes that session
 * unchanged, so the live session only changes when the user explicitly sends `/swarm on|off`.
 */
export const SwarmSessionNotice = ({
  node,
  brand,
  guard,
  onOpenTerminal,
}: {
  node: AgentNode
  brand: string
  guard: SwarmSessionGuard
  onOpenTerminal: () => void
}) => {
  const sender = useNativeCommandSender(node.task_id, node.id)
  const [sentLine, setSentLine] = useState<string | null>(null)
  if (!guard.showNotice) return null
  const { command, send } = guard
  const isCurrentAttempt = Boolean(command && sentLine === command)
  const result = isCurrentAttempt ? sender.result : null
  const error = isCurrentAttempt ? sender.error : null

  const handleSend = async () => {
    if (!command || !send.enabled || sender.sending) return
    setSentLine(command)
    await sender.send(command, false)
  }

  return (
    <div
      data-testid="swarm-session-notice"
      className="space-y-2 rounded-[var(--as-radius-sm)] border border-line bg-fill-1/70 px-3 py-2 text-[12px] leading-relaxed text-muted"
    >
      <p>该节点已有会话：保存仅更新新会话的启动设置，重启会接续当前会话且保持原有 Swarm 状态。</p>
      {command && send.visible && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            className="h-7 px-2.5 text-[12px]"
            loading={sender.sending}
            disabled={!send.enabled || sender.sending}
            title={
              send.enabled
                ? `立即向当前会话发送 ${command}（不会修改启动设置）`
                : (send.reason ?? undefined)
            }
            onClick={() => void handleSend()}
          >
            <Terminal />
            当前会话发送 {command}
          </Button>
          {send.reason && <span className="text-faint">{send.reason}</span>}
        </div>
      )}
      {command && !send.visible && (
        <p className="text-faint">如需切换当前会话，请在终端中输入 {command}。</p>
      )}
      {error && <p className="text-danger">{error}</p>}
      {result && (
        <NativeCommandResultCard result={result} brand={brand} onOpenTerminal={onOpenTerminal} />
      )}
    </div>
  )
}
