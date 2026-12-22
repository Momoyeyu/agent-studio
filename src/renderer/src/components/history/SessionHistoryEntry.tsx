import {
  Copy,
  ExternalLink,
  FileText,
  FolderOpen,
  Loader2,
  RotateCw,
  ScrollText,
  SquareTerminal,
  StickyNote,
} from 'lucide-react'
import { useState } from 'react'
import { Badge, cn, ErrorAlert, IconButton, useCopy, useToast } from '@/ui'
import type {
  HandoffReturnTarget,
  SessionHistoryEntry,
} from '../../../../shared/session-history.ts'
import type { CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { type SessionSourcesState, useSessionSources } from '../../hooks/useSessionHistory.ts'
import {
  historyEntryBadges,
  historyEntryRelation,
  historyEntryTime,
  listSessionSources,
  presetLabel,
  type ReturnAvailability,
  SESSION_KIND_LABEL,
  type SessionSourceKind,
  sessionLabel,
} from '../../session-history-view.ts'
import { CliIcon } from '../icons.tsx'
import { SESSION_KIND_ICONS } from '../session-kind-icons.ts'
import { HandoffReturnAction } from './HandoffReturnConfirm.tsx'

const SOURCE_ICONS: Record<SessionSourceKind, typeof FileText> = {
  handoff: FileText,
  note: StickyNote,
  terminal: SquareTerminal,
  transcript: ScrollText,
  previous: ScrollText,
}

const SourcesPanel = ({
  state,
  onRetry,
}: {
  state: SessionSourcesState | null
  onRetry: () => void
}) => {
  const toast = useToast()
  const { copy } = useCopy()
  if (!state || state.status === 'loading') {
    return <Loader2 size={14} className="animate-spin text-muted" aria-label="正在加载来源" />
  }
  if (state.status === 'error') {
    return (
      <div className="flex items-center gap-1.5">
        <ErrorAlert message={state.message} className="flex-1 py-1.5 text-[12px]" />
        <IconButton size="xs" tooltip="重试" onClick={onRetry}>
          <RotateCw />
        </IconButton>
      </div>
    )
  }
  const items = listSessionSources(state.sources)
  if (items.length === 0) return <p className="text-[12px] text-faint">没有可用的来源文件</p>
  const open = async (path: string) => {
    const failure = await api.openPath(path).catch(() => 'failed')
    if (failure) toast.error('无法打开该位置，可复制路径后手动查看')
  }
  return (
    <ul className="space-y-1" data-history-sources="">
      {items.map(({ key, kind, label, path }) => {
        const Icon = SOURCE_ICONS[kind]
        return (
          <li key={key} className="flex items-start gap-2 text-[12px]" data-source-kind={kind}>
            <Icon size={13} className="mt-1 shrink-0 text-muted" aria-hidden="true" />
            <span className="mt-0.5 w-[76px] shrink-0 text-muted">{label}</span>
            <span className="mt-0.5 min-w-0 flex-1 font-mono text-[11.5px] break-all text-ink/90 select-text">
              {path}
            </span>
            <IconButton
              size="xs"
              tooltip="打开"
              aria-label={`打开${label}`}
              onClick={() => void open(path)}
            >
              <ExternalLink />
            </IconButton>
            <IconButton
              size="xs"
              tooltip="复制路径"
              aria-label={`复制${label}路径`}
              onClick={() => void copy(path, '已复制路径')}
            >
              <Copy />
            </IconButton>
          </li>
        )
      })}
    </ul>
  )
}

export interface SessionHistoryEntryProps {
  entry: SessionHistoryEntry
  latest: boolean
  taskId: string
  nodeId: string
  presets: CommandPreset[]
  availability: ReturnAvailability | null
  returnBusy: boolean
  onReturn: (target: HandoffReturnTarget) => void
  onRecheck: () => void
}

export const SessionHistoryEntryRow = ({
  entry,
  latest,
  taskId,
  nodeId,
  presets,
  availability,
  returnBusy,
  onReturn,
  onRecheck,
}: SessionHistoryEntryProps) => {
  const [open, setOpen] = useState(false)
  const sources = useSessionSources(taskId, nodeId, entry.segment_id, open)
  const Icon = SESSION_KIND_ICONS[entry.kind]
  const label = SESSION_KIND_LABEL[entry.kind]
  const time = historyEntryTime(entry)
  const relation = historyEntryRelation(entry, presets)
  const switched = entry.kind === 'handoff' || entry.kind === 'return'

  return (
    <li
      data-history-entry={entry.kind}
      data-segment-id={entry.segment_id}
      className="flex gap-3 py-3"
    >
      <span
        className={cn(
          'mt-0.5 grid size-7 shrink-0 place-items-center rounded-full',
          switched ? 'bg-accent-soft text-accent' : 'bg-fill-2 text-muted'
        )}
      >
        <Icon size={14} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-[13px] font-medium text-ink">{label}</span>
          {historyEntryBadges(entry, latest).map((badge) => (
            <Badge key={badge.key} size="xs" tone={badge.tone} title={badge.title}>
              {badge.label}
            </Badge>
          ))}
          <span
            className="ml-auto shrink-0 text-[11.5px] text-faint tabular-nums"
            title={time.title}
          >
            #{entry.seq} · {time.label}
          </span>
          <IconButton
            size="xs"
            tooltip={open ? '收起来源' : '查看来源'}
            aria-expanded={open}
            active={open}
            onClick={() => setOpen((value) => !value)}
          >
            <FolderOpen />
          </IconButton>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 text-[12px] text-muted">
          <CliIcon presetId={entry.preset_id} presets={presets} size={14} />
          <span className="truncate">{presetLabel(presets, entry.preset_id)}</span>
          {entry.session_id && (
            <span className="shrink-0 font-mono text-[11.5px]" title={entry.session_id}>
              {sessionLabel(entry.session_id)}
            </span>
          )}
        </div>
        {relation && (
          <p className="truncate text-[12px] text-muted" title={relation}>
            {relation}
          </p>
        )}
        {availability && (
          <div className="pt-1">
            <HandoffReturnAction
              availability={availability}
              busy={returnBusy}
              onReturn={onReturn}
              onRecheck={onRecheck}
            />
          </div>
        )}
        {open && (
          <div className="mt-1.5 rounded-[var(--as-radius-sm)] border border-line bg-fill-1/60 px-2.5 py-2">
            <SourcesPanel state={sources.state} onRetry={sources.retry} />
          </div>
        )}
      </div>
    </li>
  )
}
