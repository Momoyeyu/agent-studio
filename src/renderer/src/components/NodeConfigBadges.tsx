import { ChevronDown, GitBranch, Link2, TriangleAlert, Waypoints } from 'lucide-react'
import { useRef, useState } from 'react'
import { Badge, cn, useCopy } from '@/ui'
import type { NodeModelSource } from '../../../shared/node-config.ts'
import { formatShortSessionId } from '../../../shared/presets.ts'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../shared/types.ts'
import {
  resolveModelBadgeSummary,
  resolveSwarmBadge,
  type SwarmBadgeState,
} from '../node-settings-form.ts'
import { describeSessionIssue } from '../session-issue.ts'
import { ModelPickerPopover } from './ModelPickerPopover.tsx'
import { formatWorktreeBranchLabel } from './worktree-ui.ts'

const modelTooltip = (
  model: string | null,
  source: NodeModelSource,
  explanation: string | null,
  interactive: boolean
): string => {
  const base = (() => {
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
  })()
  const detail = explanation && source === 'session' ? explanation : base
  return interactive ? `${detail} · 点击选择启动默认模型` : detail
}

const SessionBadge = ({
  sessionId,
  onCopySessionId,
}: {
  sessionId: string
  onCopySessionId?: (sessionId: string) => void
}) =>
  onCopySessionId ? (
    <button
      type="button"
      title={`已绑定会话 ${sessionId}（重启自动接续，点击复制）`}
      onClick={() => onCopySessionId(sessionId)}
      data-tauri-drag-region="false"
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] text-accent transition-opacity hover:opacity-85 @max-[1200px]:hidden"
    >
      <Link2 size={11} strokeWidth={2} />
      <span>{formatShortSessionId(sessionId)}</span>
    </button>
  ) : (
    <Badge tone="accent" mono title={sessionId} className="@max-[1200px]:hidden">
      <Link2 size={11} strokeWidth={2} />
      {formatShortSessionId(sessionId)}
    </Badge>
  )

const SwarmBadge = ({
  badge,
  surface,
}: {
  badge: SwarmBadgeState
  surface: 'fill-1' | 'fill-2'
}) => (
  <Badge
    tone={badge.enabled ? 'accent' : 'neutral'}
    surface={surface}
    title={badge.tooltip}
    data-tauri-drag-region="false"
    className={cn('@max-[760px]:hidden', !badge.enabled && 'text-faint')}
  >
    <Waypoints size={11} strokeWidth={1.75} aria-hidden="true" />
    {badge.label}
  </Badge>
)

export const NodeConfigBadges = ({
  node,
  preset,
  presets,
  surface = 'fill-1',
  interaction,
  enableModelPicker = true,
  onCopySessionId,
}: {
  node: AgentNode
  preset?: CommandPreset | null
  presets: CommandPreset[]
  surface?: 'fill-1' | 'fill-2'
  interaction?: NodeInteractionState | null
  enableModelPicker?: boolean
  onCopySessionId?: (sessionId: string) => void
}) => {
  const { copy } = useCopy()
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const summary = resolveModelBadgeSummary(node, preset, presets)
  const config = summary.display
  const sessionId = config.sessionId
  const swarmBadge = resolveSwarmBadge(node, preset, presets)
  const worktreeBranch = node.worktree_branch?.trim() || ''
  const pillSurface = surface === 'fill-2' ? 'bg-fill-2' : 'bg-fill-1'
  const modelClass = cn(
    'inline-flex max-w-[132px] items-center gap-1 truncate rounded-full px-2 py-0.5 text-[11.5px] text-muted @max-[760px]:hidden @[1200px]:max-w-[176px]',
    config.model ? 'font-mono' : 'text-faint',
    pillSurface,
    enableModelPicker && 'cursor-pointer transition-colors hover:bg-fill-2 hover:text-ink'
  )
  const issueInfo = describeSessionIssue(node.session_issue, node.session_issue_detail, sessionId)

  return (
    <>
      {enableModelPicker ? (
        <button
          ref={modelButtonRef}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={modelPickerOpen}
          aria-label={`模型 ${config.model ?? '默认模型'}`}
          title={modelTooltip(config.model, config.modelSource, summary.explanation, true)}
          onClick={() => setModelPickerOpen((open) => !open)}
          data-tauri-drag-region="false"
          className={modelClass}
        >
          <span className="truncate">{config.model ?? '默认模型'}</span>
          <ChevronDown size={11} strokeWidth={1.75} className="shrink-0 opacity-60" />
        </button>
      ) : (
        <span
          title={modelTooltip(config.model, config.modelSource, summary.explanation, false)}
          data-tauri-drag-region="false"
          className={modelClass}
        >
          <span className="truncate">{config.model ?? '默认模型'}</span>
        </span>
      )}
      <span
        className={cn(
          'shrink-0 rounded-full px-2 py-0.5 text-[11.5px] whitespace-nowrap text-muted @max-[480px]:hidden',
          pillSurface
        )}
      >
        {config.modeLabel}
      </span>
      {swarmBadge && <SwarmBadge badge={swarmBadge} surface={surface} />}
      {worktreeBranch && (
        <button
          type="button"
          title={`独立 Worktree 分支 ${worktreeBranch}（基于 ${node.worktree_base || 'HEAD'}，点击复制）`}
          onClick={() => void copy(worktreeBranch, '已复制分支名')}
          data-tauri-drag-region="false"
          className={cn(
            'inline-flex max-w-[150px] shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] text-muted transition-opacity hover:opacity-85 @max-[1200px]:hidden',
            pillSurface
          )}
        >
          <GitBranch size={11} strokeWidth={2} className="shrink-0" />
          <span className="truncate">{formatWorktreeBranchLabel(worktreeBranch)}</span>
        </button>
      )}
      {sessionId && <SessionBadge sessionId={sessionId} onCopySessionId={onCopySessionId} />}
      {issueInfo && (
        <span
          title={`${issueInfo.bannerTitle}：${issueInfo.description}`}
          data-tauri-drag-region="false"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-danger-soft px-2 py-0.5 text-[11px] text-danger"
        >
          <TriangleAlert size={11} strokeWidth={2} />
          <span>{issueInfo.badgeLabel}</span>
        </span>
      )}
      {modelPickerOpen && (
        <ModelPickerPopover
          key={node.id}
          node={node}
          preset={preset}
          presets={presets}
          interaction={interaction}
          anchorEl={modelButtonRef.current}
          onClose={() => setModelPickerOpen(false)}
        />
      )}
    </>
  )
}
