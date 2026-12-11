import { Link2 } from 'lucide-react'
import { cn } from '@/ui'
import { type NodeModelSource, resolveNodeDisplayConfig } from '../../../shared/node-config.ts'
import { formatShortSessionId } from '../../../shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'

const modelTooltip = (model: string | null, source: NodeModelSource): string => {
  if (!model || source === 'default') {
    return '当前使用 CLI 默认模型（会话上报后将显示具体型号）'
  }
  switch (source) {
    case 'session':
      return `当前会话实际模型：${model}`
    case 'config':
      return `CLI 配置的默认模型：${model}`
    case 'command':
      return `启动指令指定模型：${model}`
    default:
      return `指定模型：${model}`
  }
}

export const NodeConfigBadges = ({
  node,
  preset,
  presets,
  surface = 'fill-1',
  onCopySessionId,
}: {
  node: AgentNode
  preset?: CommandPreset | null
  presets: CommandPreset[]
  surface?: 'fill-1' | 'fill-2'
  onCopySessionId?: (sessionId: string) => void
}) => {
  const config = resolveNodeDisplayConfig(node, preset, presets)
  const sessionId = config.sessionId
  const pillSurface = surface === 'fill-2' ? 'bg-fill-2' : 'bg-fill-1'

  return (
    <>
      <span
        title={config.startupCommand ? `启动指令：${config.startupCommand}` : config.cliLabel}
        className={cn(
          'max-w-[180px] shrink-0 truncate rounded-full px-2.5 py-0.5 text-[12px] font-medium text-muted',
          pillSurface
        )}
      >
        {config.cliLabel}
      </span>
      <span
        title={modelTooltip(config.model, config.modelSource)}
        className={cn(
          'max-w-[180px] truncate rounded-full px-2.5 py-0.5 text-[11.5px] text-muted',
          config.model ? 'font-mono' : 'text-faint',
          pillSurface
        )}
      >
        {config.model ?? '默认模型'}
      </span>
      <span
        className={cn('shrink-0 rounded-full px-2.5 py-0.5 text-[12px] text-muted', pillSurface)}
      >
        {config.modeLabel}
      </span>
      {sessionId &&
        (onCopySessionId ? (
          <button
            type="button"
            title={`已绑定会话 ${sessionId}（重启自动接续，点击复制）`}
            onClick={() => onCopySessionId(sessionId)}
            className="titlebar-no-drag inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] text-accent transition-opacity hover:opacity-85"
          >
            <Link2 size={11} strokeWidth={2} />
            <span>{formatShortSessionId(sessionId)}</span>
          </button>
        ) : (
          <span
            title={sessionId}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] text-accent"
          >
            <Link2 size={11} strokeWidth={2} />
            {formatShortSessionId(sessionId)}
          </span>
        ))}
    </>
  )
}
