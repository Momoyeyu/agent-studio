import { GitBranch, Link2 } from 'lucide-react'
import { Badge, cn, useCopy } from '@/ui'
import { type NodeModelSource, resolveNodeDisplayConfig } from '../../../shared/node-config.ts'
import { formatShortSessionId } from '../../../shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../../shared/types.ts'
import { formatWorktreeBranchLabel } from './worktree-ui.ts'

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
  const { copy } = useCopy()
  const config = resolveNodeDisplayConfig(node, preset, presets)
  const sessionId = config.sessionId
  const worktreeBranch = node.worktree_branch?.trim() || ''
  const pillSurface = surface === 'fill-2' ? 'bg-fill-2' : 'bg-fill-1'

  return (
    <>
      <span
        title={config.startupCommand ? `启动指令：${config.startupCommand}` : config.cliLabel}
        className={cn(
          'max-w-[130px] shrink-0 truncate rounded-full px-2.5 py-0.5 text-[12px] font-medium text-muted @max-[640px]:max-w-[96px] @max-[440px]:hidden @[896px]:max-w-[180px]',
          pillSurface
        )}
      >
        {config.cliLabel}
      </span>
      <span
        title={modelTooltip(config.model, config.modelSource)}
        className={cn(
          'min-w-[88px] max-w-[160px] truncate rounded-full px-2.5 py-0.5 text-[11.5px] text-muted @max-[760px]:hidden @[896px]:max-w-[180px]',
          config.model ? 'font-mono' : 'text-faint',
          pillSurface
        )}
      >
        {config.model ?? '默认模型'}
      </span>
      <span
        className={cn(
          'shrink-0 rounded-full px-2.5 py-0.5 text-[12px] whitespace-nowrap text-muted',
          pillSurface
        )}
      >
        {config.modeLabel}
      </span>
      {worktreeBranch && (
        <button
          type="button"
          title={`独立 Worktree 分支 ${worktreeBranch}（基于 ${node.worktree_base || 'HEAD'}，点击复制）`}
          onClick={() => void copy(worktreeBranch, '已复制分支名')}
          className={cn(
            'titlebar-no-drag inline-flex max-w-[170px] shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] text-muted transition-opacity hover:opacity-85 @max-[896px]:hidden',
            pillSurface
          )}
        >
          <GitBranch size={11} strokeWidth={2} className="shrink-0" />
          <span className="truncate">{formatWorktreeBranchLabel(worktreeBranch)}</span>
        </button>
      )}
      {sessionId &&
        (onCopySessionId ? (
          <button
            type="button"
            title={`已绑定会话 ${sessionId}（重启自动接续，点击复制）`}
            onClick={() => onCopySessionId(sessionId)}
            className="titlebar-no-drag inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] text-accent transition-opacity hover:opacity-85 @max-[896px]:hidden"
          >
            <Link2 size={11} strokeWidth={2} />
            <span>{formatShortSessionId(sessionId)}</span>
          </button>
        ) : (
          <Badge tone="accent" mono title={sessionId} className="@max-[896px]:hidden">
            <Link2 size={11} strokeWidth={2} />
            {formatShortSessionId(sessionId)}
          </Badge>
        ))}
    </>
  )
}
